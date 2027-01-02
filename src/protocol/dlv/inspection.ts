/**
 * Delve extended inspection
 *
 * Type, symbol, target-metadata and thread-batch introspection built on the
 * Delve RPC client. Extracted from DlvClient so the ExtendedDebugProtocol
 * inspection queries live in a focused module; the client delegates to it
 * and shares its rpc client, connection guard and breakpoint map.
 */

import type { ExtendedBreakpointInfo, TypeInfo, SymbolInfo, TargetMetadata, ThreadBatchInfo } from "../extended.js";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import { DlvRpcClient } from "./rpc.js";
import type { DlvBreakpoint } from "./types.js";
import * as debuggerApi from "./api/debugger.js";
import * as infoApi from "./api/info.js";
import * as miscApi from "./api/misc.js";
import * as stackApi from "./api/stack.js";
import * as variableApi from "./api/variable.js";

/** Extended inspection queries for the Delve client */
export class DlvInspection {
  constructor(
    private readonly rpc: DlvRpcClient,
    private readonly ensureConnected: () => void,
    private readonly breakpointMap: Map<string, DlvBreakpoint>,
  ) {}

  async getBreakpointInfo(id: string): Promise<ExtendedBreakpointInfo> {
    this.ensureConnected();
    const bp = this.breakpointMap.get(id);
    if (!bp) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidInput,
        `Breakpoint ${id} not found`,
        { id },
      );
    }

    return {
      id: id,
      location: `${bp.file}:${bp.line}`,
      enabled: !bp.disabled,
      hitCount: bp.hitCount,
      ignoreCount: 0,
      condition: bp.Cond || null,
    };
  }

  async getTypeInfo(typeName: string, includeFields?: boolean, _includeTemplateArgs?: boolean): Promise<TypeInfo> {
    this.ensureConnected();

    // Use listTypes to find type info
    const types = await infoApi.listTypes(this.rpc, typeName);
    const matchedType = types.find(t => t.name === typeName) || types[0];

    if (!matchedType) {
      throw new APIError(
        ErrorType.CommandError,
        ErrorCodes.ResourceNotFound,
        `Type '${typeName}' not found`,
        { typeName },
      );
    }

    // Try to get fields via eval if requested
    let fields: TypeInfo["fields"] = [];
    if (includeFields) {
      try {
        const scope = variableApi.createEvalScope(0, 0);
        // Use a dummy eval to get the type's fields
        const result = await variableApi.evalExpr(this.rpc, `reflect.TypeOf(${typeName}{})`, scope);
        // Map fields from the type's structure
        try {
          if (result.children) {
            fields = result.children.map((child) => ({
              name: child.name,
              typeName: child.type,
              offset: 0,
              byteSize: 0,
              isStatic: false,
            }));
          }
        } catch {
          // If eval fails, use the children info from the type
          if (result.children) {
            fields = result.children.map((child) => ({
              name: child.name,
              typeName: child.type,
              offset: 0,
              byteSize: 0,
              isStatic: false,
            }));
          }
        }
      } catch {
        // Fields not available
      }
    }

    return {
      name: matchedType.name,
      byteSize: matchedType.size,
      isPointer: false,
      isArray: false,
      isStruct: matchedType.kind === 7, // Struct kind
      isClass: false,
      isUnion: false,
      isEnumeration: false,
      numTemplateArgs: 0,
      templateArgs: [],
      fields,
      baseClasses: [],
      enumValues: [],
    };
  }

  async getSymbol(threadId: string, frameIndex: number, symbolName?: string, fuzzyMatch?: boolean): Promise<SymbolInfo> {
    this.ensureConnected();

    if (symbolName) {
      // Try to find the symbol by searching functions, types, and packages
      try {
        // Search functions first
        const functions = await infoApi.listFunctions(this.rpc, fuzzyMatch ? "" : symbolName);
        const matchedFunc = fuzzyMatch
          ? functions.find(f => f.toLowerCase().includes(symbolName.toLowerCase()))
          : functions.find(f => f === symbolName);

        if (matchedFunc) {
          return {
            name: matchedFunc,
            type: "code",
            address: 0,
            size: 0,
            module: "go",
          };
        }
      } catch {
        // Fall through
      }

      try {
        // Search types
        const types = await infoApi.listTypes(this.rpc, fuzzyMatch ? "" : symbolName);
        const matchedType = fuzzyMatch
          ? types.find(t => t.name.toLowerCase().includes(symbolName.toLowerCase()))
          : types.find(t => t.name === symbolName);

        if (matchedType) {
          return {
            name: matchedType.name,
            type: "data",
            address: 0,
            size: matchedType.size,
            module: "go",
          };
        }
      } catch {
        // Fall through
      }

      try {
        // Search packages as module info
        const packages = await infoApi.listPackages(this.rpc, fuzzyMatch ? "" : symbolName);
        const matchedPkg = fuzzyMatch
          ? packages.find(p => p.toLowerCase().includes(symbolName.toLowerCase()))
          : packages.find(p => p === symbolName);

        if (matchedPkg) {
          return {
            name: matchedPkg,
            type: "code",
            address: 0,
            size: 0,
            module: "go",
          };
        }
      } catch {
        // Fall through
      }

      throw new APIError(
        ErrorType.CommandError,
        ErrorCodes.ResourceNotFound,
        `Symbol '${symbolName}' not found`,
        { symbolName },
      );
    }

    // No symbol name: return current function context
    try {
      const state = await debuggerApi.getState(this.rpc);
      const goroutine = state.currentGoroutine;
      if (goroutine?.currentLoc?.function?.name) {
        return {
          name: goroutine.currentLoc.function.name,
          type: "code",
          address: 0,
          size: 0,
          module: "go",
        };
      }
    } catch {
      // Fall through
    }

    throw new APIError(
      ErrorType.CommandError,
      ErrorCodes.ResourceNotFound,
      "Could not resolve symbol for current context",
      { threadId, frameIndex },
    );
  }

  async getTargetMetadata(): Promise<TargetMetadata> {
    this.ensureConnected();
    const target = await miscApi.getTarget(this.rpc);

    // Get package count for numModules
    let numModules = 0;
    try {
      const packages = await infoApi.listPackages(this.rpc);
      numModules = packages.length;
    } catch {
      // Packages unavailable
    }

    return {
      executable: target.cmd[0] || "",
      triple: "go",
      numModules,
      numSections: 0,
      numSymbols: 0,
    };
  }

  async getThreadBatchInfo(threadId: string): Promise<ThreadBatchInfo> {
    this.ensureConnected();

    const goroutineId = parseInt(threadId, 10);
    const rawFrames = await stackApi.stacktraceFull(this.rpc, goroutineId, 50);

    // Get module names from listPackages
    let modules: string[] = [];
    try {
      modules = await infoApi.listPackages(this.rpc);
    } catch {
      // Packages unavailable
    }

    return {
      threadId,
      functions: rawFrames.map(f => f.function?.name ?? "<unknown>"),
      files: rawFrames.map(f => f.file),
      lines: rawFrames.map(f => f.line),
      addresses: rawFrames.map(f => BigInt(f.pc)),
      modules,
    };
  }
}
