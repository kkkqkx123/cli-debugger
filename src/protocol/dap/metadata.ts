/**
 * DAP metadata and extended queries: protocol descriptors, target metadata,
 * thread batches, symbols, type info and feature detection.
 */

import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import type { VersionInfo, Capabilities } from "../../types/metadata.js";
import type {
  TargetMetadata,
  ThreadBatchInfo,
  SymbolInfo,
  TypeInfo,
} from "../extended.js";
import type { PerfTargetHint } from "../../types/perf.js";
import type { BaseDAPClient } from "./client.js";

export function protocolName(client: BaseDAPClient): string {
  return client.adapterConfig.name;
}

export function supportedLanguages(client: BaseDAPClient): string[] {
  return client.adapterConfig.languages;
}

export async function version(client: BaseDAPClient): Promise<VersionInfo> {
  return {
    protocolVersion: client.adapterConfig.protocolVersion,
    runtimeVersion: "N/A",
    runtimeName: client.adapterConfig.runtimeName,
    description: `${client.adapterConfig.name} DAP adapter`,
  };
}

export async function capabilities(_client: BaseDAPClient): Promise<Capabilities> {
  return {
    supportsVersion: true,
    supportsThreads: true,
    supportsStack: true,
    supportsLocals: true,
    supportsBreakpoints: true,
    supportsSuspend: true, // pause
    supportsResume: true, // continue
    supportsStep: true,
    supportsCont: true,
    supportsNext: true,
    supportsFinish: true,
    supportsEvents: true,
    supportsWatchMode: false,
    supportsStreaming: false,
  };
}

export async function getTargetMetadata(client: BaseDAPClient): Promise<TargetMetadata> {
  // Try to get modules count
  let numModules = 0;
  try {
    const modResponse = await client.sendDAPRequest("modules");
    const modBody = modResponse.body as { modules?: unknown[] } | undefined;
    if (modBody?.modules) {
      numModules = modBody.modules.length;
    }
  } catch {
    // Modules unavailable
  }

  return {
    executable: client.adapterConfig.name,
    triple: "unknown",
    numModules,
    numSections: 0,
    numSymbols: 0,
  };
}

/**
 * Get batch thread information using DAP threads + stackTrace.
 */
export async function getThreadBatchInfo(
  client: BaseDAPClient,
  threadId: string,
  maxLevels: number = 200,
): Promise<ThreadBatchInfo> {
  const dapThreadId = client.toDAPThreadId(threadId);
  const response = await client.sendDAPRequest("stackTrace", {
    threadId: dapThreadId,
    startFrame: 0,
    levels: maxLevels,
  });
  const body = response.body as
    | {
        stackFrames?: Array<{
          name: string;
          source?: { path?: string };
          line: number;
          instructionPointerReference?: string;
        }>;
      }
    | undefined;
  if (!body?.stackFrames) {
    return {
      threadId,
      functions: [],
      files: [],
      lines: [],
      addresses: [],
      modules: [],
    };
  }

  const functions: string[] = [];
  const files: string[] = [];
  const lines: number[] = [];
  const addresses: bigint[] = [];

  for (const frame of body.stackFrames) {
    functions.push(frame.name);
    files.push(frame.source?.path ?? "unknown");
    lines.push(frame.line);
    // Use instructionPointerReference when available, fall back to 0
    const addr = frame.instructionPointerReference
      ? parseInt(frame.instructionPointerReference, 16) || 0
      : 0;
    addresses.push(BigInt(addr));
  }

  // Try to get module names from DAP modules request (best-effort)
  let modules: string[] = [];
  try {
    const modResponse = await client.sendDAPRequest("modules");
    const modBody = modResponse.body as { modules?: Array<{ name: string }> } | undefined;
    if (modBody?.modules) {
      modules = modBody.modules.map((m) => m.name);
    }
  } catch {
    // Modules unavailable
  }

  return {
    threadId,
    functions,
    files,
    lines,
    addresses,
    modules,
  };
}

/**
 * Get symbol information using DAP stackTrace and evaluate (best-effort).
 */
export async function getSymbol(
  client: BaseDAPClient,
  threadId: string,
  frameIndex: number,
  symbolName?: string,
  _fuzzyMatch?: boolean,
): Promise<SymbolInfo> {
  if (!symbolName) {
    // Get current frame context to find the function name
    try {
      const dapThreadId = client.toDAPThreadId(threadId);
      const response = await client.sendDAPRequest("stackTrace", {
        threadId: dapThreadId,
        startFrame: frameIndex,
        levels: 1,
      });
      const body = response.body as { stackFrames?: Array<{ name: string }> } | undefined;
      if (body?.stackFrames?.[0]) {
        return {
          name: body.stackFrames[0].name,
          type: "code",
          address: 0,
          size: 0,
          module: client.adapterConfig.name,
        };
      }
    } catch {
      // Fall through
    }
  } else {
    // Try to evaluate the symbol name in the correct frame context
    try {
      const dapThreadId = client.toDAPThreadId(threadId);
      // First get the frame ID for proper evaluation context
      const stackResponse = await client.sendDAPRequest("stackTrace", {
        threadId: dapThreadId,
        startFrame: frameIndex,
        levels: 1,
      });
      const stackBody = stackResponse.body as
        | { stackFrames?: Array<{ id: number; instructionPointerReference?: string }> }
        | undefined;
      const frameId = stackBody?.stackFrames?.[0]?.id;

      const evalArgs: Record<string, unknown> = {
        expression: symbolName,
        context: "repl",
      };
      if (frameId !== undefined) {
        evalArgs["frameId"] = frameId;
      }
      const response = await client.sendDAPRequest("evaluate", evalArgs);
      const body = response.body as { result?: string; type?: string } | undefined;
      if (body) {
        const address = stackBody?.stackFrames?.[0]?.instructionPointerReference
          ? parseInt(stackBody.stackFrames[0].instructionPointerReference, 16) || 0
          : 0;
        return {
          name: symbolName,
          type: "data",
          address,
          size: 0,
          module: client.adapterConfig.name,
        };
      }
    } catch {
      // Fall through
    }
  }

  throw new APIError(
    ErrorType.CommandError,
    ErrorCodes.ResourceNotFound,
    `Symbol '${symbolName ?? "<current>"}' not found`,
    { threadId, frameIndex, symbolName },
  );
}

/**
 * Get type information using DAP evaluate and variablesReference.
 */
export async function getTypeInfo(
  client: BaseDAPClient,
  typeName: string,
  includeFields?: boolean,
  _includeTemplateArgs?: boolean,
): Promise<TypeInfo> {
  // Use typeof to get language-level type information, then try to get fields
  let typeResult = "";
  let evalBody: { result?: string; type?: string; variablesReference?: number } | undefined;
  let fields: TypeInfo["fields"] = [];

  try {
    // Step 1: Try typeof first (works for any identifier, doesn't need to be a variable)
    const typeofResponse = await client.sendDAPRequest("evaluate", {
      expression: `typeof ${typeName}`,
      context: "repl",
    });
    const typeofBody = typeofResponse.body as { result?: string } | undefined;
    typeResult = typeofBody?.result ?? "";
  } catch {
    // typeof failed, will try other approaches
  }

  // Step 2: Try to evaluate the expression for variablesReference (for field resolution)
  if (includeFields || !typeResult) {
    try {
      const evalResponse = await client.sendDAPRequest("evaluate", {
        expression: typeName,
        context: "repl",
      });
      evalBody = evalResponse.body as
        | { result?: string; type?: string; variablesReference?: number }
        | undefined;

      if (!typeResult && evalBody?.type) {
        typeResult = evalBody.type;
      }

      // If we have a variablesReference, use it to get detailed field info
      if (includeFields && evalBody?.variablesReference && evalBody.variablesReference > 0) {
        fields = await resolveTypeFieldsFromVarRef(client, evalBody.variablesReference);
      }
    } catch {
      // Evaluate failed, use what we have from typeof
    }
  }

  if (!typeResult) {
    typeResult = "unknown";
  }

  return {
    name: typeName,
    byteSize: 0,
    isPointer: typeResult.includes("pointer"),
    isArray:
      typeResult.includes("array") ||
      typeResult.includes("Array") ||
      evalBody?.result?.startsWith("[") === true,
    isStruct: typeResult.includes("object") || typeResult.includes("Object"),
    isClass: typeResult.includes("class") || typeResult.includes("function"),
    isUnion: false,
    isEnumeration: false,
    numTemplateArgs: 0,
    templateArgs: [],
    fields,
    baseClasses: [],
    enumValues: [],
  };
}

/**
 * Resolve type fields via DAP variablesReference chain.
 */
async function resolveTypeFieldsFromVarRef(
  client: BaseDAPClient,
  variablesReference: number,
): Promise<TypeInfo["fields"]> {
  try {
    const response = await client.sendDAPRequest("variables", {
      variablesReference,
    });
    const body = response.body as
      | { variables?: Array<{ name: string; value: string; type?: string; variablesReference?: number }> }
      | undefined;
    if (body?.variables) {
      return body.variables.map((v) => ({
        name: v.name,
        typeName: v.type ?? "unknown",
        offset: 0,
        byteSize: 0,
        isStatic: false,
      }));
    }
  } catch {
    // Ignore errors
  }
  return [];
}

/**
 * Check if a specific feature is supported by the adapter.
 * Bridges FeatureNames (ExtendedDebugProtocol) and DAP adapter capabilities.
 */
export function supportsFeature(client: BaseDAPClient, feature: string): boolean {
  // Map FeatureNames to DAP adapter capabilities
  const featureNameToDAP: Record<string, string> = {
    eval: "evaluate",
    symbolInfo: "", // DAP doesn't support symbol query natively
    // DAP models both stepBack and reverseContinue behind supportsStepBack
    reverse: "supportsStepBack",
  };

  // Features that are always supported by BaseDAPClient
  const alwaysSupported: Record<string, boolean> = {
    extendedBreakpointInfo: true,
    targetMetadata: true,
    threadBatchInfo: true,
    typeInfo: true,
    expandVariable: true,
    enableDisableBreakpoint: true,
    symbolInfo: true,
  };

  // Features that are never supported by DAP
  const neverSupported: Record<string, boolean> = {};

  // Check always-supported features first
  const alwaysSupportedValue = alwaysSupported[feature];
  if (alwaysSupportedValue !== undefined) {
    return alwaysSupportedValue;
  }

  // Check never-supported features
  if (feature in neverSupported) {
    return false;
  }

  // Map to DAP capability name and check or fall through to adapterCapabilities
  const dapCapability = featureNameToDAP[feature];
  if (dapCapability) {
    return client.adapterCapabilities[dapCapability] ?? false;
  }

  // Direct check in adapterCapabilities (for DAP-specific feature names)
  return client.adapterCapabilities[feature] ?? false;
}

/** Build a perf target hint from the DAP process event, when a PID is known. */
export async function resolvePerfTargetHint(
  client: BaseDAPClient,
): Promise<PerfTargetHint | null> {
  if (client.targetProcessId === undefined) {
    return null;
  }
  const runtimeName = client.adapterConfig.runtimeName;
  const runtime: PerfTargetHint["runtime"] =
    runtimeName === "python"
      ? "python"
      : runtimeName === "js"
        ? "js"
        : runtimeName === "dotnet"
          ? "dotnet"
          : runtimeName === "ruby"
            ? "ruby"
            : runtimeName === "php"
              ? "php"
              : runtimeName === "rust"
                ? "rust"
                : "unknown";
  return {
    launchPid: client.targetProcessId,
    runtime,
    source: "pid",
    ...(client.targetProcessName === undefined ? {} : { name: client.targetProcessName }),
  };
}

/** DAP-based adapters support the perf domain. */
export function supportsPerf(_client: BaseDAPClient): boolean {
  return true;
}