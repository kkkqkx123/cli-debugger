/**
 * DAP (Debug Adapter Protocol) Client
 *
 * Implements the DebugProtocol interface using DAP messages.
 * This is a base class that py-debug and js-debug extend with
 * language-specific configurations.
 */

import type { DebugProtocol } from "../base.js";
import type { ExtendedDebugProtocol } from "../extended.js";
import type { DebugConfig } from "../../types/config.js";
import { DebugConfigSchema } from "../../types/config.js";
import type { VersionInfo, Capabilities } from "../../types/metadata.js";
import type {
  ThreadInfo,
  StackFrame,
  BreakpointInfo,
  Variable,
  DebugEvent,
} from "../../types/debug.js";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import type { EvalOptions, EvalResult, ExtendedBreakpointInfo, TargetMetadata, ExpandedVariable, TypeInfo, ThreadBatchInfo, SymbolInfo } from "../extended.js";
import { DAPTransport, type DAPEvent } from "./transport.js";
import type { PerfTargetHint } from "../../types/perf.js";

/**
 * DAP-specific configuration (beyond base DebugConfig)
 */
export interface DAPAdapterConfig {
  /** Adapter name (e.g., "py-debug", "js-debug") */
  name: string;
  /** Supported languages */
  languages: string[];
  /** Runtime name for metadata */
  runtimeName: string;
  /** Launch configuration for the adapter */
  launchConfig: Record<string, unknown>;
  /** Protocol version string */
  protocolVersion: string;
}

/**
 * Base DAP client implementing the DebugProtocol interface
 */
export abstract class BaseDAPClient implements DebugProtocol, ExtendedDebugProtocol {
  protected config: DebugConfig;
  protected adapterConfig: DAPAdapterConfig;
  protected transport: DAPTransport | null = null;
  protected connected = false;
  protected adapterID: string | null = null;
  protected breakpointMap = new Map<string, { id: string; dapId: number; location: string; enabled: boolean; hitCount: number; condition?: string; hitCondition?: string }>();
  /** Maps source path to set of breakpoint IDs for that source (for proper DAP setBreakpoints per-source replacement) */
  protected breakpointSourceMap = new Map<string, Set<string>>();
  protected nextBreakpointId = 1;
  protected exceptionBreakpointMap = new Map<string, { bpId: string; dapFilter: string }>(); // requested filter -> bpId + adapter filter
  /** Exception breakpoint filters advertised by the adapter (initialize response) */
  protected exceptionBreakpointFilters: Array<{ filter: string; label?: string; default?: boolean }> = [];
  protected eventQueue: DebugEvent[] = [];
  protected eventQueueLocked = false;
  /** Waiters woken when a new event is enqueued or the connection drops */
  private eventWaiters: Array<{ wake: () => void }> = [];
  /** Active push consumer; non-null while a push consumer owns the events */
  private eventHandler: ((event: DebugEvent) => void) | null = null;
  /** PID reported by the DAP process event */
  protected targetProcessId: number | undefined;
  /** Process name reported by the DAP process event */
  protected targetProcessName: string | undefined;
  protected static readonly MAX_EVENT_QUEUE = 1000;
  protected adapterCapabilities: Record<string, boolean> = {};

  constructor(config: DebugConfig, adapterConfig: DAPAdapterConfig) {
    this.config = DebugConfigSchema.parse(config);
    this.adapterConfig = adapterConfig;
  }

  // ==================== Lifecycle ====================

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    const transport = new DAPTransport(
      this.config.host,
      this.config.port,
      this.config.timeout,
    );

    // Register event handlers before connecting
    transport.onEvent("stopped", (event: DAPEvent) => this.handleStoppedEvent(event));
    transport.onEvent("continued", (event: DAPEvent) => this.handleContinuedEvent(event));
    transport.onEvent("output", (event: DAPEvent) => this.handleOutputEvent(event));
    transport.onEvent("breakpoint", (event: DAPEvent) => this.handleBreakpointEvent(event));
    transport.onEvent("terminated", () => this.handleTerminatedEvent());
    transport.onEvent("exited", () => this.handleTerminatedEvent());
    transport.onEvent("thread", (event: DAPEvent) => this.handleThreadEvent(event));
    transport.onEvent("process", (event: DAPEvent) => this.handleProcessEvent(event));

    await transport.connect();
    this.transport = transport;

    try {
      // Step 1: Initialize
      const initResponse = await transport.sendRequest("initialize", {
        clientID: "cli-debugger-sdk",
        clientName: "CLI Debugger SDK",
        adapterID: this.adapterConfig.name,
        locale: "en",
        linesStartAt1: true,
        columnsStartAt1: true,
        pathFormat: "path",
        supportsVariableType: true,
        supportsVariablePaging: false,
        supportsRunInTerminalRequest: false,
        supportsMemoryReferences: false,
        supportsProgressReporting: false,
        supportsInvalidatedEvent: false,
      });

      if (initResponse.body && typeof initResponse.body === "object") {
        const body = initResponse.body as Record<string, unknown>;
        this.adapterID = (body["adapterID"] as string) || this.adapterConfig.name;
        this.parseCapabilities(body);
      }

      // Step 2: Launch/Attach + wait for the "initialized" event.
      // Use the "request" field from launchConfig to determine the command.
      // Some adapters (e.g. debugpy) defer the launch/attach response until
      // after configurationDone, so success of the launch request alone does
      // not resolve; instead we race the initialized event against a launch
      // failure and the configured timeout, so a broken launch surfaces as a
      // clear error instead of an opaque timeout on the next command.
      const launchRequest = (this.adapterConfig.launchConfig["request"] as string) || "launch";
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn();
        };
        const timer = setTimeout(
          () =>
            finish(() =>
              reject(
                new APIError(
                  ErrorType.ConnectionError,
                  ErrorCodes.ConnectionTimeout,
                  `DAP adapter did not emit the 'initialized' event within ${this.config.timeout}ms`,
                  { adapter: this.adapterConfig.name, timeout: this.config.timeout },
                ),
              ),
            ),
          this.config.timeout,
        );
        transport.onEvent("initialized", () => finish(resolve));
        transport
          .sendRequest(launchRequest, {
            ...this.adapterConfig.launchConfig,
            noDebug: false,
          })
          .then(
            () => {
              // Response may be deferred by some adapters; keep waiting for
              // the initialized event.
            },
            (err) =>
              finish(() =>
                reject(
                  err instanceof APIError
                    ? err
                    : new APIError(
                        ErrorType.ConnectionError,
                        ErrorCodes.ConnectionFailed,
                        `Failed to ${launchRequest} debug target: ${err instanceof Error ? err.message : String(err)}`,
                        { adapter: this.adapterConfig.name, request: launchRequest },
                        err,
                      ),
                ),
              ),
          );
      });

      // Step 5: ConfigurationDone
      await transport.sendRequest("configurationDone");

      // DAP doesn't support framesAt1 based on our initialize request
      this.connected = true;
    } catch (err) {
      await transport.close();
      this.transport = null;
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.connected && this.transport) {
      try {
        // Send DAP disconnect request before closing the connection
        await this.transport.sendRequest("disconnect", {
          restart: false,
          terminateDebuggee: false,
        });
      } catch {
        // Ignore disconnect errors (adapter may already be closing)
      }
    }
    this.connected = false;
    if (this.transport) {
      const transport = this.transport;
      this.transport = null;
      await transport.close();
    }
    this.wakeEventWaiters();
    this.breakpointMap.clear();
    this.breakpointSourceMap.clear();
    this.eventQueue = [];
  }

  isConnected(): boolean {
    return this.connected && this.transport !== null && this.transport.isConnected();
  }

  // ==================== Metadata ====================

  protocolName(): string {
    return this.adapterConfig.name;
  }

  supportedLanguages(): string[] {
    return this.adapterConfig.languages;
  }

  async version(): Promise<VersionInfo> {
    return {
      protocolVersion: this.adapterConfig.protocolVersion,
      runtimeVersion: "N/A",
      runtimeName: this.adapterConfig.runtimeName,
      description: `${this.adapterConfig.name} DAP adapter`,
    };
  }

  async capabilities(): Promise<Capabilities> {
    return {
      supportsVersion: true,
      supportsThreads: true,
      supportsStack: true,
      supportsLocals: true,
      supportsBreakpoints: true,
      supportsSuspend: true,  // pause
      supportsResume: true,   // continue
      supportsStep: true,
      supportsCont: true,
      supportsNext: true,
      supportsFinish: true,
      supportsEvents: true,
      supportsWatchMode: false,
      supportsStreaming: false,
    };
  }

  async getTargetMetadata(): Promise<TargetMetadata> {
    // Try to get modules count
    let numModules = 0;
    try {
      const modResponse = await this.sendDAPRequest("modules");
      const modBody = modResponse.body as { modules?: unknown[] } | undefined;
      if (modBody?.modules) {
        numModules = modBody.modules.length;
      }
    } catch {
      // Modules unavailable
    }

    return {
      executable: this.adapterConfig.name,
      triple: "unknown",
      numModules,
      numSections: 0,
      numSymbols: 0,
    };
  }

  // ==================== Thread Management ====================

  async threads(): Promise<ThreadInfo[]> {
    const response = await this.sendDAPRequest("threads");
    const body = response.body as { threads: Array<{ id: number; name: string }> } | undefined;
    if (!body || !body.threads) {
      return [];
    }

    return body.threads.map((t) => {
      const localId = this.toLocalThreadId(t.id);
      return {
        id: localId,
        name: t.name,
        state: "unknown",
        status: "unknown",
        isSuspended: false,
        isDaemon: false,
        priority: 0,
        createdAt: new Date(),
      };
    });
  }

  async stack(threadId: string): Promise<StackFrame[]> {
    const dapThreadId = this.toDAPThreadId(threadId);
    const response = await this.sendDAPRequest("stackTrace", {
      threadId: dapThreadId,
    });
    const body = response.body as { stackFrames?: Array<{ id: number; name: string; line: number; column: number; source?: { path?: string }; presentationHint?: string }> } | undefined;
    if (!body || !body.stackFrames) {
      return [];
    }

    return body.stackFrames.map((f) => ({
      id: String(f.id),
      location: f.source?.path || "unknown",
      method: f.name,
      line: f.line,
      isNative: f.presentationHint === "label",
    }));
  }

  async threadState(threadId: string): Promise<string> {
    // DAP doesn't have a direct threadState, get from threads list
    const threads = await this.threads();
    const thread = threads.find((t) => t.id === threadId);
    return thread?.state || "unknown";
  }

  // ==================== Execution Control ====================

  async suspend(threadId?: string): Promise<void> {
    if (threadId) {
      const dapThreadId = this.toDAPThreadId(threadId);
      await this.sendDAPRequest("pause", { threadId: dapThreadId });
    } else {
      // Pause all threads - DAP requires a threadId, use the first one
      const threads = await this.threads();
      if (threads.length > 0 && threads[0]) {
        const dapThreadId = this.toDAPThreadId(threads[0].id);
        await this.sendDAPRequest("pause", { threadId: dapThreadId });
      }
    }
  }

  async resume(threadId?: string): Promise<void> {
    // Some adapters (e.g. debugpy) defer the continue response until the
    // next stop or termination; sending it fire-and-forget avoids a spurious
    // timeout while the stopped event drives the actual flow.
    const sendContinue = (threadId: string): Promise<void> => {
      const dapThreadId = this.toDAPThreadId(threadId);
      return this.sendDAPRequest("continue", { threadId: dapThreadId }).then(
        () => undefined,
        () => undefined,
      );
    };
    if (threadId) {
      await sendContinue(threadId);
    } else {
      const threads = await this.threads();
      for (const t of threads) {
        await sendContinue(t.id);
      }
    }
  }

  async stepInto(threadId: string): Promise<void> {
    const dapThreadId = this.toDAPThreadId(threadId);
    // Step responses may also be deferred by some adapters; the subsequent
    // stopped event is what the caller actually waits for.
    await this.sendDAPRequest("stepIn", { threadId: dapThreadId }).then(
      () => undefined,
      () => undefined,
    );
  }

  async stepOver(threadId: string): Promise<void> {
    const dapThreadId = this.toDAPThreadId(threadId);
    await this.sendDAPRequest("next", { threadId: dapThreadId }).then(
      () => undefined,
      () => undefined,
    );
  }

  async stepOut(threadId: string): Promise<void> {
    const dapThreadId = this.toDAPThreadId(threadId);
    await this.sendDAPRequest("stepOut", { threadId: dapThreadId }).then(
      () => undefined,
      () => undefined,
    );
  }

  // ==================== Breakpoint Management ====================

  async setBreakpoint(
    location: string,
    condition?: string,
    type?: "line" | "method-entry" | "method-exit" | "exception" | "field-access" | "field-modify" | "class-load" | "class-unload" | "thread-start" | "thread-death",
    hitCount?: number,
  ): Promise<string> {
    const hitCondition =
      hitCount && hitCount > 0 ? String(Math.floor(hitCount)) : undefined;
    // Handle method-entry breakpoints via DAP setFunctionBreakpoints
    if (type === "method-entry") {
      const bpId = `function_bp_${this.nextBreakpointId++}`;
      const response = await this.sendDAPRequest("setFunctionBreakpoints", {
        breakpoints: [
          {
            name: location,
            condition,
            ...(hitCondition ? { hitCondition } : {}),
          },
        ],
      });
      const body = response.body as { breakpoints?: Array<{ id?: number }> } | undefined;
      const dapId = body?.breakpoints?.[0]?.id ?? 0;
      this.breakpointMap.set(bpId, {
        id: bpId,
        dapId,
        location,
        enabled: true,
        hitCount: 0,
        condition,
        hitCondition,
      });
      return bpId;
    }

    // Handle exception breakpoints separately via DAP setExceptionBreakpoints
    if (type === "exception") {
      // location is the requested exception filter name/alias; resolve it
      // against the filters advertised by the adapter.
      const requested = location || "uncaught";
      const dapFilter = this.resolveExceptionFilter(requested);
      // Track the exception breakpoint
      const bpId = `exception_bp_${this.nextBreakpointId++}`;
      this.exceptionBreakpointMap.set(requested, { bpId, dapFilter });
      this.breakpointMap.set(bpId, {
        id: bpId,
        dapId: 0,
        location,
        enabled: true,
        hitCount: 0,
      });
      // DAP setExceptionBreakpoints replaces the whole filter set, so
      // re-sync all currently tracked filters.
      await this.syncExceptionBreakpoints();
      return bpId;
    }

    // Parse location: "file:line" (DAP uses source + line)
    const { sourcePath, line } = this.parseFileLocation(location);

    // Create the breakpoint entry before syncing with DAP adapter
    const bpId = `bp_${this.nextBreakpointId++}`;
    this.breakpointMap.set(bpId, {
      id: bpId,
      dapId: 0,
      location: `${sourcePath}:${line}`,
      enabled: true,
      hitCount: 0,
      condition,
      hitCondition,
    });

    // Register in source tracking map
    let sourceBps = this.breakpointSourceMap.get(sourcePath);
    if (!sourceBps) {
      sourceBps = new Set();
      this.breakpointSourceMap.set(sourcePath, sourceBps);
    }
    sourceBps.add(bpId);

    // Sync ALL breakpoints for this source with the DAP adapter (replaces all previous)
    await this.resolveDAPBreakpoints(sourcePath);

    return bpId;
  }

  async removeBreakpoint(id: string): Promise<void> {
    // Check exception breakpoints first
    for (const [requested, entry] of this.exceptionBreakpointMap.entries()) {
      if (entry.bpId === id) {
        this.exceptionBreakpointMap.delete(requested);
        this.breakpointMap.delete(id);
        // DAP setExceptionBreakpoints replaces the whole filter set, so
        // re-sync the remaining filters with the adapter.
        if (this.isConnected()) {
          await this.syncExceptionBreakpoints();
        }
        return;
      }
    }
    const bp = this.breakpointMap.get(id);
    if (!bp) {
      return;
    }

    // Extract source path from location
    const { sourcePath } = this.parseFileLocation(bp.location);

    this.breakpointMap.delete(id);

    // Remove from source tracking map
    const sourceBps = this.breakpointSourceMap.get(sourcePath);
    if (sourceBps) {
      sourceBps.delete(id);
      if (sourceBps.size === 0) {
        this.breakpointSourceMap.delete(sourcePath);
      }
    }

    // Re-sync with DAP adapter: send updated breakpoint list for this source
    if (this.isConnected()) {
      await this.resolveDAPBreakpoints(sourcePath);
    }
  }

  async clearBreakpoints(): Promise<void> {
    const hadExceptionBps = this.exceptionBreakpointMap.size > 0;
    this.breakpointMap.clear();
    this.exceptionBreakpointMap.clear();
    this.breakpointSourceMap.clear();
    // DAP doesn't have a clearBreakpoints command.
    // Line breakpoints are cleared per-source file; exception filters stay
    // active in the adapter until told otherwise, so re-sync them (empty).
    if (hadExceptionBps && this.isConnected()) {
      await this.syncExceptionBreakpoints().catch(() => {
        // Best-effort sync on clear
      });
    }
  }

  /**
   * Enable a breakpoint by ID.
   * DAP doesn't have a native enable/disable command, so we simulate it
   * by toggling the local enabled flag and re-syncing the breakpoints.
   */
  async enableBreakpoint(id: string): Promise<void> {
    const bp = this.breakpointMap.get(id);
    if (!bp) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidInput,
        `Breakpoint ${id} not found`,
        { id },
      );
    }
    if (bp.enabled) return;

    bp.enabled = true;

    // Re-sync the source file's breakpoints with DAP adapter
    try {
      if (this.isConnected()) {
        const { sourcePath } = this.parseFileLocation(bp.location);
        await this.resolveDAPBreakpoints(sourcePath);
      }
    } catch {
      // If re-sync fails, revert the flag
      bp.enabled = false;
      throw new APIError(
        ErrorType.ProtocolError,
        ErrorCodes.ProtocolError,
        `Failed to enable breakpoint ${id}`,
        { id },
      );
    }
  }

  /**
   * Disable a breakpoint by ID.
   * DAP doesn't have a native enable/disable command, so we simulate it
   * by toggling the local enabled flag and re-syncing the breakpoints.
   */
  async disableBreakpoint(id: string): Promise<void> {
    const bp = this.breakpointMap.get(id);
    if (!bp) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidInput,
        `Breakpoint ${id} not found`,
        { id },
      );
    }
    if (!bp.enabled) return;

    bp.enabled = false;

    // Re-sync the source file's breakpoints with DAP adapter (excluding this one)
    try {
      if (this.isConnected()) {
        const { sourcePath } = this.parseFileLocation(bp.location);
        await this.resolveDAPBreakpoints(sourcePath);
      }
    } catch {
      // If re-sync fails, revert the flag
      bp.enabled = true;
      throw new APIError(
        ErrorType.ProtocolError,
        ErrorCodes.ProtocolError,
        `Failed to disable breakpoint ${id}`,
        { id },
      );
    }
  }

  async breakpoints(): Promise<BreakpointInfo[]> {
    return Array.from(this.breakpointMap.values()).map((bp) => ({
      id: bp.id,
      location: bp.location,
      enabled: bp.enabled,
      hitCount: bp.hitCount,
      ...(bp.condition ? { condition: bp.condition } : {}),
      ...(bp.hitCondition ? { hitCondition: bp.hitCondition } : {}),
    }));
  }

  async getBreakpointInfo(id: string): Promise<ExtendedBreakpointInfo> {
    if (!this.isConnected()) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
      );
    }
    // Check exception breakpoints first
    for (const [, entry] of this.exceptionBreakpointMap.entries()) {
      if (entry.bpId === id) {
        const bp = this.breakpointMap.get(id);
        if (!bp) break;
        return {
          id: bp.id,
          location: bp.location,
          enabled: bp.enabled,
          hitCount: bp.hitCount || 0,
          ignoreCount: 0,
          condition: null,
        };
      }
    }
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
      id: bp.id,
      location: bp.location,
      enabled: bp.enabled,
      hitCount: bp.hitCount || 0,
      ignoreCount: 0,
      condition: null,
    };
  }

  // ==================== Variable Inspection ====================

  async locals(threadId: string, frameIndex: number): Promise<Variable[]> {
    const dapThreadId = this.toDAPThreadId(threadId);

    // Step 1: Get stack trace to find frame IDs
    const stackResponse = await this.sendDAPRequest("stackTrace", {
      threadId: dapThreadId,
      startFrame: frameIndex,
      levels: 1,
    });
    const stackBody = stackResponse.body as { stackFrames?: Array<{ id: number }> } | undefined;
    if (!stackBody?.stackFrames || stackBody.stackFrames.length === 0 || !stackBody.stackFrames[0]) {
      return [];
    }

    const frameId = stackBody.stackFrames[0].id;

    // Step 2: Get scopes for the frame
    const scopesResponse = await this.sendDAPRequest("scopes", { frameId });
    const scopesBody = scopesResponse.body as { scopes?: Array<{ variablesReference: number; name: string }> } | undefined;
    if (!scopesBody?.scopes) {
      return [];
    }

    // Step 3: Get variables from the locals scope. Adapters name it
    // differently ("Local", "Locals"), so match case-insensitively by
    // prefix instead of relying on array order.
    const localScope =
      scopesBody.scopes.find((s) => s.name.toLowerCase().startsWith("local")) ??
      scopesBody.scopes[0];
    if (!localScope || localScope.variablesReference === 0) {
      return [];
    }

    const variablesResponse = await this.sendDAPRequest("variables", {
      variablesReference: localScope.variablesReference,
    });
    const variablesBody = variablesResponse.body as { variables?: Array<{ name: string; value: string; type: string; variablesReference: number }> } | undefined;
    if (!variablesBody?.variables) {
      return [];
    }

    return variablesBody.variables.map((v) => ({
      name: v.name,
      type: v.type || typeof v.value,
      value: this.parseVariableValue(v.value, v.type, v.variablesReference),
      isPrimitive: v.variablesReference === 0,
      isNull: v.value === "null" || v.value === "undefined",
    }));
  }

  async fields(objectId: string): Promise<Variable[]> {
    const variablesReference = parseInt(objectId, 10);
    if (isNaN(variablesReference) || variablesReference === 0) {
      return [];
    }

    const response = await this.sendDAPRequest("variables", {
      variablesReference,
    });
    const body = response.body as { variables?: Array<{ name: string; value: string; type: string; variablesReference: number }> } | undefined;
    if (!body?.variables) {
      return [];
    }

    return body.variables.map((v) => ({
      name: v.name,
      type: v.type || typeof v.value,
      value: this.parseVariableValue(v.value, v.type, v.variablesReference),
      isPrimitive: v.variablesReference === 0,
      isNull: v.value === "null" || v.value === "undefined",
    }));
  }

  async setField(objectId: string, fieldId: string, value: unknown): Promise<void> {
    // Try DAP setVariable if the adapter supports it
    const variablesReference = parseInt(objectId, 10);
    if (!isNaN(variablesReference) && variablesReference > 0) {
      await this.sendDAPRequest("setVariable", {
        variablesReference,
        name: fieldId,
        value: String(value),
      });
      return;
    }
    throw new APIError(
      ErrorType.InternalError,
      ErrorCodes.NotImplemented,
      "DAP setVariable requires a valid variablesReference",
    );
  }

  // ==================== Expression Evaluation ====================

  async eval(
    expression: string,
    threadId: string,
    frameIndex: number,
    _options?: EvalOptions,
  ): Promise<EvalResult> {
    const dapThreadId = this.toDAPThreadId(threadId);

    // Get the frame ID for evaluation context
    const stackResponse = await this.sendDAPRequest("stackTrace", {
      threadId: dapThreadId,
      startFrame: frameIndex,
      levels: 1,
    });
    const stackBody = stackResponse.body as { stackFrames?: Array<{ id: number }> } | undefined;
    if (!stackBody?.stackFrames || stackBody.stackFrames.length === 0 || !stackBody.stackFrames[0]) {
      throw new APIError(
        ErrorType.InternalError,
        ErrorCodes.NotImplemented,
        "No stack frame found for expression evaluation",
      );
    }

    const frameId = stackBody.stackFrames[0].id;
    const response = await this.sendDAPRequest("evaluate", {
      expression,
      frameId,
      context: "repl",
    });
    const body = response.body as { result?: unknown; type?: string; presentationHint?: string } | undefined;
    return {
      value: body?.result ?? null,
      type: body?.type || "unknown",
    };
  }

  // ==================== Feature Detection ====================

  /**
   * Resolve a requested exception filter name/alias against the filters
   * advertised by the adapter in the initialize response.
   * Common aliases: uncaught/unhandled -> uncaught, raised/caught -> raised,
   * all/any -> raised. When no filter matches, fall back to the first
   * uncaught-ish filter, then the first advertised filter. When the adapter
   * advertised no filters, pass the request through unchanged.
   * @param requested - Requested filter name or alias
   * @returns Resolved adapter filter id
   */
  protected resolveExceptionFilter(requested: string): string {
    const filters = this.exceptionBreakpointFilters;
    if (filters.length === 0) return requested;
    const aliasMap: Record<string, string> = {
      uncaught: "uncaught",
      unhandled: "uncaught",
      caught: "caught",
      raised: "raised",
      all: "raised",
      any: "raised",
    };
    const wanted = (aliasMap[requested.toLowerCase()] ?? requested).toLowerCase();
    const exact = filters.find((f) => f.filter.toLowerCase() === wanted);
    if (exact) return exact.filter;
    const partial = filters.find((f) => f.filter.toLowerCase().includes(wanted));
    if (partial) return partial.filter;
    const fallback =
      filters.find((f) => f.filter.toLowerCase().includes("uncaught")) ?? filters[0];
    return fallback ? fallback.filter : requested;
  }

  /**
   * Push the currently tracked exception filters to the adapter.
   * DAP setExceptionBreakpoints replaces the whole filter set.
   */
  protected async syncExceptionBreakpoints(): Promise<void> {
    const filters = Array.from(
      new Set(
        Array.from(this.exceptionBreakpointMap.values()).map((e) => e.dapFilter),
      ),
    );
    await this.sendDAPRequest("setExceptionBreakpoints", {
      filters,
      exceptionOptions: [],
    });
  }

  /**
   * Parse capabilities from the DAP initialize response body
   */
  protected parseCapabilities(body: Record<string, unknown>): void {
    const capMap: Record<string, string> = {
      supportsConditionalBreakpoints: "conditionalBreakpoints",
      supportsSetVariable: "setVariable",
      supportsEvaluateForHovers: "evaluate",
      supportsExceptionInfoRequest: "exceptionInfo",
      supportsTerminateRequest: "terminate",
      supportsFunctionBreakpoints: "functionBreakpoints",
      supportsHitConditionalBreakpoints: "hitConditionalBreakpoints",
      supportsSteppingGranularity: "steppingGranularity",
      supportsValueFormattingOptions: "valueFormattingOptions",
      supportsReadMemoryRequest: "readMemory",
      supportsDisassembleRequest: "disassemble",
    };
    for (const [key, feature] of Object.entries(capMap)) {
      this.adapterCapabilities[feature] = body[key] === true;
    }
    // Cache the advertised exception breakpoint filters for later
    // filter-name negotiation in setBreakpoint(type="exception").
    if (Array.isArray(body["exceptionBreakpointFilters"])) {
      this.exceptionBreakpointFilters = (
        body["exceptionBreakpointFilters"] as Array<Record<string, unknown>>
      )
        .filter(
          (f): f is Record<string, unknown> =>
            typeof f === "object" &&
            f !== null &&
            typeof f["filter"] === "string",
        )
        .map((f) => ({
          filter: f["filter"] as string,
          ...(typeof f["label"] === "string" ? { label: f["label"] as string } : {}),
          ...(f["default"] === true ? { default: true } : {}),
        }));
    } else {
      this.exceptionBreakpointFilters = [];
    }
  }

  /**
   * Recursively expand variable fields using DAP VariablesReference chain
   * @param objectId - DAP variablesReference (as string)
   * @param depth - Recursion depth (default: 1)
   * @param maxChildren - Maximum children to fetch at each level (default: 50)
   * @returns Array of ExpandedVariable with nested children
   */
  async expandVariable(objectId: string, depth: number = 1, maxChildren: number = 50): Promise<ExpandedVariable[]> {
    const ref = parseInt(objectId, 10);
    if (isNaN(ref) || ref <= 0) {
      return [];
    }

    const response = await this.sendDAPRequest("variables", {
      variablesReference: ref,
      count: maxChildren,
    });
    const body = response.body as { variables?: Array<{ name: string; value: string; type?: string; variablesReference?: number }> } | undefined;
    if (!body?.variables || !Array.isArray(body.variables)) {
      return [];
    }

    const result: ExpandedVariable[] = [];
    for (const v of body.variables) {
      const entry: ExpandedVariable = {
        name: v.name,
        type: v.type ?? typeof v.value,
        value: v.value,
        isPrimitive: !v.variablesReference || v.variablesReference <= 0,
        isNull: v.value === "null" || v.value === "undefined" || v.value === null,
      };

      if (!entry.isPrimitive && depth > 1) {
        entry.objectId = String(v.variablesReference);
        entry.children = await this.expandVariable(String(v.variablesReference), depth - 1, maxChildren);
      }

      result.push(entry);
    }

    return result;
  }

  /**
   * Get batch thread information using DAP threads + stackTrace
   * @param threadId - Thread ID to query
   * @returns ThreadBatchInfo with function/file/line info for each frame
   */
  async getThreadBatchInfo(threadId: string, maxLevels: number = 200): Promise<ThreadBatchInfo> {
    const dapThreadId = this.toDAPThreadId(threadId);
    const response = await this.sendDAPRequest("stackTrace", {
      threadId: dapThreadId,
      startFrame: 0,
      levels: maxLevels,
    });
    const body = response.body as { stackFrames?: Array<{ name: string; source?: { path?: string }; line: number; instructionPointerReference?: string }> } | undefined;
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
      const modResponse = await this.sendDAPRequest("modules");
      const modBody = modResponse.body as { modules?: Array<{ name: string }> } | undefined;
      if (modBody?.modules) {
        modules = modBody.modules.map(m => m.name);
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
   * Get symbol information using DAP stackTrace and evaluate (best-effort)
   * @param threadId - Thread ID for context
   * @param frameIndex - Stack frame index
   * @param symbolName - Optional symbol name to query
   * @param fuzzyMatch - Enable fuzzy matching (not supported in DAP base)
   * @returns SymbolInfo with basic symbol details
   */
  async getSymbol(threadId: string, frameIndex: number, symbolName?: string, _fuzzyMatch?: boolean): Promise<SymbolInfo> {
    if (!symbolName) {
      // Get current frame context to find the function name
      try {
        const dapThreadId = this.toDAPThreadId(threadId);
        const response = await this.sendDAPRequest("stackTrace", {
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
            module: this.adapterConfig.name,
          };
        }
      } catch {
        // Fall through
      }
    } else {
      // Try to evaluate the symbol name in the correct frame context
      try {
        const dapThreadId = this.toDAPThreadId(threadId);
        // First get the frame ID for proper evaluation context
        const stackResponse = await this.sendDAPRequest("stackTrace", {
          threadId: dapThreadId,
          startFrame: frameIndex,
          levels: 1,
        });
        const stackBody = stackResponse.body as { stackFrames?: Array<{ id: number; instructionPointerReference?: string }> } | undefined;
        const frameId = stackBody?.stackFrames?.[0]?.id;

        const evalArgs: Record<string, unknown> = {
          expression: symbolName,
          context: "repl",
        };
        if (frameId !== undefined) {
          evalArgs["frameId"] = frameId;
        }
        const response = await this.sendDAPRequest("evaluate", evalArgs);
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
            module: this.adapterConfig.name,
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
   * Get type information using DAP evaluate and variablesReference
   * @param typeName - Type name to query
   * @param includeFields - Whether to include fields
   * @returns TypeInfo with type details
   */
  async getTypeInfo(typeName: string, includeFields?: boolean, _includeTemplateArgs?: boolean): Promise<TypeInfo> {
    // Use typeof to get language-level type information, then try to get fields
    let typeResult = "";
    let evalBody: { result?: string; type?: string; variablesReference?: number } | undefined;
    let fields: TypeInfo["fields"] = [];

    try {
      // Step 1: Try typeof first (works for any identifier, doesn't need to be a variable)
      const typeofResponse = await this.sendDAPRequest("evaluate", {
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
        const evalResponse = await this.sendDAPRequest("evaluate", {
          expression: typeName,
          context: "repl",
        });
        evalBody = evalResponse.body as { result?: string; type?: string; variablesReference?: number } | undefined;

        if (!typeResult && evalBody?.type) {
          typeResult = evalBody.type;
        }

        // If we have a variablesReference, use it to get detailed field info
        if (includeFields && evalBody?.variablesReference && evalBody.variablesReference > 0) {
          fields = await this.resolveTypeFieldsFromVarRef(evalBody.variablesReference);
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
      isArray: typeResult.includes("array") || typeResult.includes("Array") || (evalBody?.result?.startsWith("[") === true),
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
   * Resolve type fields via DAP variablesReference chain
   */
  private async resolveTypeFieldsFromVarRef(variablesReference: number): Promise<TypeInfo["fields"]> {
    try {
      const response = await this.sendDAPRequest("variables", {
        variablesReference,
      });
      const body = response.body as { variables?: Array<{ name: string; value: string; type?: string; variablesReference?: number }> } | undefined;
      if (body?.variables) {
        return body.variables.map(v => ({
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
   * Check if a specific feature is supported by the adapter
   * Bridges between FeatureNames (from ExtendedDebugProtocol) and DAP adapter capabilities.
   * @param feature - Feature name (FeatureNames constant, or DAP capability name)
   * @returns true if the feature is supported
   */
  supportsFeature(feature: string): boolean {
    // Map FeatureNames to DAP adapter capabilities
    const featureNameToDAP: Record<string, string> = {
      eval: "evaluate",
      symbolInfo: "", // DAP doesn't support symbol query natively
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
      return this.adapterCapabilities[dapCapability] ?? false;
    }

    // Direct check in adapterCapabilities (for DAP-specific feature names)
    return this.adapterCapabilities[feature] ?? false;
  }

  // ==================== P2: Advanced Debug Queries ====================

  /**
   * Get exception information for a thread
   * @param threadId - Thread ID to query
   * @returns Exception details (type, message, stack trace)
   */
  async exceptionInfo(threadId: string): Promise<{
    id: number;
    description: string;
    breakMode: string;
    details?: {
      message?: string;
      typeName?: string;
      stackTrace?: string;
    };
  }> {
    const dapThreadId = this.toDAPThreadId(threadId);
    const response = await this.sendDAPRequest("exceptionInfo", {
      threadId: dapThreadId,
    });
    const body = response.body as {
      exceptionId?: number;
      description?: string;
      breakMode?: string;
      details?: { message?: string; typeName?: string; stackTrace?: string };
    } | undefined;
    return {
      id: body?.exceptionId ?? 0,
      description: body?.description ?? "",
      breakMode: body?.breakMode ?? "unhandled",
      details: body?.details,
    };
  }

  /**
   * Get list of loaded source files
   * @returns List of source file paths
   */
  async loadedSources(): Promise<string[]> {
    const response = await this.sendDAPRequest("loadedSources");
    const body = response.body as { sources?: Array<{ path?: string; name?: string }> } | undefined;
    if (!body?.sources) {
      return [];
    }
    return body.sources.map((s) => s.path ?? s.name ?? "unknown");
  }

  /**
   * Query valid breakpoint locations in a source file
   * @param sourcePath - Path to the source file
   * @param line - Optional line number to query around
   * @returns Array of valid breakpoint line numbers
   */
  async breakpointLocations(sourcePath: string, line?: number): Promise<number[]> {
    const args: Record<string, unknown> = {
      source: { path: sourcePath },
    };
    if (line !== undefined) {
      args["line"] = line;
    }
    const response = await this.sendDAPRequest("breakpointLocations", args);
    const body = response.body as { breakpoints?: Array<{ line: number }> } | undefined;
    if (!body?.breakpoints) {
      return [];
    }
    return body.breakpoints.map((bp) => bp.line);
  }

  // ==================== P3: Lifecycle Extensions ====================

  /**
   * Terminate the debuggee process
   * @param restart - Whether to restart after termination
   */
  async terminate(restart?: boolean): Promise<void> {
    await this.sendDAPRequest("terminate", {
      restart: restart ?? false,
    });
  }

  /**
   * Get list of loaded modules
   * @returns List of module information
   */
  async modules(): Promise<Array<{
    id: number | string;
    name: string;
    path?: string;
    version?: string;
    isOptimized?: boolean;
  }>> {
    const response = await this.sendDAPRequest("modules");
    const body = response.body as { modules?: Array<{
      id: number | string;
      name: string;
      path?: string;
      version?: string;
      isOptimized?: boolean;
    }> } | undefined;
    return body?.modules ?? [];
  }

  // ==================== Event Handling ====================

  async waitForEvent(timeout?: number): Promise<DebugEvent | null> {
    const startTime = Date.now();
    const effectiveTimeout = timeout ?? this.config.timeout;

    // First check if we have queued events
    if (this.eventQueue.length > 0) {
      return this.eventQueue.shift() ?? null;
    }
    if (!this.connected) return null;

    // Sleep until an event arrives (enqueueEvent wakes us) or the deadline
    // expires instead of busy-polling the queue.
    while (Date.now() - startTime < effectiveTimeout) {
      if (this.eventQueue.length > 0) {
        return this.eventQueue.shift() ?? null;
      }
      if (!this.connected) return null;
      await this.waitForEventChange(effectiveTimeout - (Date.now() - startTime));
    }

    return null;
  }

  /** Drain all queued events without waiting. */
  drainEvents(): DebugEvent[] {
    return this.eventQueue.splice(0);
  }

  /**
   * Register an event-push consumer (EventPushCapable). While a handler is
   * set, decoded events are delivered straight to it and never enter the
   * queue; passing null restores waitForEvent/drainEvents semantics.
   */
  setEventHandler(handler: ((event: DebugEvent) => void) | null): void {
    this.eventHandler = handler;
  }

  /**
   * Wait for the next stop-type event (breakpoint/step/pause/exception/
   * stopped/terminated), skipping output and state chatter. Skipped events
   * are preserved in their original order for later waitForEvent consumers.
   * @param timeout - Maximum wait in milliseconds (defaults to config.timeout)
   * @returns The next stop event, or null on timeout
   */
  async waitForStopEvent(timeout?: number): Promise<DebugEvent | null> {
    const effectiveTimeout = timeout ?? this.config.timeout;
    const startTime = Date.now();
    const stopTypes = new Set(["breakpoint", "step", "pause", "exception", "stopped", "terminated"]);
    const skipped: DebugEvent[] = [];
    while (Date.now() - startTime < effectiveTimeout) {
      const event = this.eventQueue.shift() ?? null;
      if (event === null) {
        if (!this.connected) break;
        // Sleep until a new event is enqueued instead of busy-polling;
        // re-queued skipped events do not wake waiters, so consumers that
        // are still filtering cannot observe their own replay.
        await this.waitForEventChange(effectiveTimeout - (Date.now() - startTime));
        continue;
      }
      if (!stopTypes.has(event.type)) {
        skipped.push(event);
        continue;
      }
      // Preserve the skipped events in their original order for later consumers
      this.eventQueue.unshift(...skipped);
      return event;
    }
    // Timed out or disconnected: re-queue whatever was skipped
    this.eventQueue.unshift(...skipped);
    return null;
  }

  /**
   * Resolve when the event queue changes (event enqueued, connection closed)
   * or the timeout expires. The promise carries no payload: waiters must
   * re-check queue state after waking.
   */
  private waitForEventChange(timeoutMs: number): Promise<void> {
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiter: { wake: () => void; timer?: ReturnType<typeof setTimeout> } = {
        wake: () => {
          if (waiter.timer !== undefined) clearTimeout(waiter.timer);
          const index = this.eventWaiters.indexOf(waiter);
          if (index >= 0) this.eventWaiters.splice(index, 1);
          resolve();
        },
      };
      waiter.timer = setTimeout(waiter.wake, timeoutMs);
      this.eventWaiters.push(waiter);
    });
  }

  /** Wake all pending event waiters so they re-check queue/connection state */
  private wakeEventWaiters(): void {
    const waiters = this.eventWaiters.splice(0);
    for (const waiter of waiters) waiter.wake();
  }

  // ==================== Protected Helpers ====================

  /**
   * Parse a "file:line" breakpoint location into its source path and line.
   *
   * Windows drive-letter paths ("C:\app.py:10") carry their own colon after
   * the drive letter, so the split must skip it and use the last remaining
   * colon. A location without a usable line suffix falls back to line 1.
   */
  protected parseFileLocation(location: string): { sourcePath: string; line: number } {
    const start = /^[A-Za-z]:/.test(location) ? 2 : 0;
    const colonIndex = location.lastIndexOf(":");
    if (colonIndex < start) {
      return { sourcePath: location, line: 1 };
    }
    const sourcePath = location.substring(0, colonIndex);
    const line = parseInt(location.substring(colonIndex + 1), 10);
    return isNaN(line) ? { sourcePath, line: 1 } : { sourcePath, line };
  }

  /**
   * Override to provide DAP variable value parsing
   */
  protected parseVariableValue(value: string, type: string, _variablesReference: number): unknown {
    // DAP returns values as strings - try to parse common types
    if (value === "null" || value === "undefined") {
      return value;
    }
    if (type === "number") {
      const num = Number(value);
      return isNaN(num) ? value : num;
    }
    if (type === "boolean") {
      return value === "true";
    }
    // For objects, return a summary string
    if (_variablesReference > 0) {
      return value; // e.g., "{...}" or "[...]"
    }
    return value;
  }

  /**
   * Send a DAP request through the transport
   */
  protected async sendDAPRequest(command: string, args?: unknown) {
    if (!this.transport || !this.connected) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected to DAP adapter",
      );
    }
    return this.transport.sendRequest(command, args);
  }

  /**
   * Resolve a source path by syncing all enabled breakpoints for the source to DAP adapter.
   * This follows DAP protocol: breakpoints are set per-source and replaced on every update.
   */
  protected async resolveDAPBreakpoints(sourcePath: string): Promise<Array<{ id: number; verified: boolean }>> {
    // Get all enabled breakpoints for this source
    const sourceBpIds = this.breakpointSourceMap.get(sourcePath);
    const enabledBps: Array<{ line: number; condition?: string; hitCondition?: string }> = [];

    if (sourceBpIds) {
      for (const bpId of sourceBpIds) {
        const bp = this.breakpointMap.get(bpId);
        if (bp && bp.enabled) {
          // Parse line from location "file:line"
          const { line } = this.parseFileLocation(bp.location);
          enabledBps.push({
            line,
            ...(bp.condition ? { condition: bp.condition } : {}),
            ...(bp.hitCondition ? { hitCondition: bp.hitCondition } : {}),
          });
        }
      }
    }

    // Send all enabled breakpoints for this source to DAP (replaces all previous)
    const response = await this.sendDAPRequest("setBreakpoints", {
      source: { path: sourcePath },
      breakpoints: enabledBps,
    });
    const body = response.body as { breakpoints?: Array<{ id: number; verified: boolean; line: number }> } | undefined;

    const dapBps = body?.breakpoints || [];

    // Update the dapId in our local map to match what the adapter assigned
    let i = 0;
    if (sourceBpIds) {
      for (const bpId of sourceBpIds) {
        const bp = this.breakpointMap.get(bpId);
        if (bp && bp.enabled && i < dapBps.length) {
          const dapBp = dapBps[i];
          if (dapBp) {
            bp.dapId = dapBp.id;
          }
        }
        i++;
      }
    }

    return dapBps;
  }

  /**
   * Map DAP thread IDs to local thread IDs. The mapping is the identity
   * (local ids are the string form of the DAP numeric ids), so no registry
   * is needed.
   */
  protected toLocalThreadId(dapThreadId: number): string {
    return String(dapThreadId);
  }

  /**
   * Map a local thread ID back to the DAP thread ID. Local ids are always
   * produced by {@link toLocalThreadId}, so parsing is deterministic; an
   * unparseable id is rejected instead of leaking NaN into a DAP request.
   */
  protected toDAPThreadId(localId: string): number {
    const directId = parseInt(localId, 10);
    if (isNaN(directId)) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.InvalidThreadId,
        `Invalid thread id: ${localId}`,
        { threadId: localId },
      );
    }
    return directId;
  }

  // ==================== Event Handlers ====================

  private handleStoppedEvent(event: DAPEvent): void {
    const body = event.body as { threadId?: number; reason?: string; hitBreakpointIds?: number[] } | undefined;
    const threadId = body?.threadId !== undefined
      ? this.toLocalThreadId(body.threadId)
      : "unknown";
    const reason = body?.reason || "unknown";

    // Update hit counts for breakpoints
    if (body?.hitBreakpointIds) {
      for (const dapBpId of body.hitBreakpointIds) {
        for (const [, bp] of this.breakpointMap) {
          if (bp.dapId === dapBpId) {
            bp.hitCount++;
          }
        }
      }
    }

    this.enqueueEvent({
      type: this.mapStopReason(reason),
      threadId,
      location: reason,
      timestamp: new Date(),
      data: event.body,
    });
  }

  private mapStopReason(reason: string): DebugEvent["type"] {
    const normalized = reason.toLowerCase();
    if (normalized === "exception") return "exception";
    if (normalized === "pause") return "pause";
    if (normalized === "step" || normalized === "next" || normalized.startsWith("step")) {
      return "step";
    }
    if (normalized.includes("breakpoint") || normalized === "entry") {
      return "breakpoint";
    }
    return "stopped";
  }

  private handleContinuedEvent(event: DAPEvent): void {
    const body = event.body as { threadId?: number } | undefined;
    const threadId = body?.threadId !== undefined
      ? this.toLocalThreadId(body.threadId)
      : "unknown";

    this.enqueueEvent({
      type: "state",
      threadId,
      location: "continued",
      timestamp: new Date(),
      data: event.body,
    });
  }

  private handleOutputEvent(event: DAPEvent): void {
    const body = event.body as { output?: string; category?: string; threadId?: number } | undefined;
    const threadId = body?.threadId !== undefined
      ? this.toLocalThreadId(body.threadId)
      : "unknown";

    this.enqueueEvent({
      type: "output",
      threadId,
      location: "output",
      timestamp: new Date(),
      data: [body?.output || ""],
    });
  }

  private handleBreakpointEvent(_event: DAPEvent): void {
    // DAP breakpoint events are usually about breakpoint verification
    // We handle breakpoint hits via stopped events
  }

  // ==================== Extended Features ====================

  private handleTerminatedEvent(): void {
    this.enqueueEvent({
      type: "terminated",
      threadId: "",
      location: "terminated",
      timestamp: new Date(),
      data: {},
    });
    this.connected = false;
    this.wakeEventWaiters();
  }

  private handleThreadEvent(event: DAPEvent): void {
    const body = event.body as { threadId?: number; reason?: string } | undefined;
    const threadId = body?.threadId !== undefined
      ? this.toLocalThreadId(body.threadId)
      : "unknown";

    this.enqueueEvent({
      type: "thread",
      threadId,
      location: body?.reason || "started",
      timestamp: new Date(),
      data: event.body,
    });
  }

  private enqueueEvent(event: DebugEvent): void {
    if (this.eventHandler !== null) {
      // Consumer mode: the event belongs to the push consumer and must not
      // re-enter the queue. Consumer failures must not break the adapter
      // event pipeline.
      try {
        this.eventHandler(event);
      } catch {
        // Swallow consumer errors; the session keeps processing events.
      }
      return;
    }
    if (this.eventQueue.length >= BaseDAPClient.MAX_EVENT_QUEUE) {
      this.eventQueue.shift(); // Drop oldest event to keep queue bounded
    }
    this.eventQueue.push(event);
    this.wakeEventWaiters();
  }

  private handleProcessEvent(event: DAPEvent): void {
    const body = event.body as
      | { systemProcessId?: number; name?: string }
      | undefined;
    if (
      body?.systemProcessId !== undefined &&
      Number.isInteger(body.systemProcessId) &&
      body.systemProcessId > 0
    ) {
      this.targetProcessId = body.systemProcessId;
    }
    if (body?.name !== undefined) {
      this.targetProcessName = body.name;
    }
  }

  async resolvePerfTargetHint(): Promise<PerfTargetHint | null> {
    if (this.targetProcessId === undefined) {
      return null;
    }
    const runtimeName = this.adapterConfig.runtimeName;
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
      launchPid: this.targetProcessId,
      runtime,
      source: "pid",
      ...(this.targetProcessName === undefined
        ? {}
        : { name: this.targetProcessName }),
    };
  }

  supportsPerf(): boolean {
    return true;
  }
}