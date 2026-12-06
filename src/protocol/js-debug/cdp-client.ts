/**
 * Node.js CDP (Chrome DevTools Protocol) debug client
 *
 * Implements the unified DebugProtocol interface on top of the Node.js
 * inspector's CDP endpoint (--inspect) over WebSocket. Only the Debugger,
 * Runtime and Log domains are used.
 *
 * Launch sessions pause the target right after attach ("entry pause"):
 * node --inspect-brk cannot be used for third-party CDP attach (the target
 * freezes without a reachable paused state on current Node.js), so the
 * client schedules Debugger.pause immediately after Debugger.enable to get
 * an equivalent start-paused behavior without requiring a sleep window in
 * the target program.
 *
 * Usage:
 *   const client = new CdpDebugClient({ protocol: "js-debug", host: "127.0.0.1", port: 9229 });
 *   await client.connect();
 */

import * as path from "node:path";
import { pathToFileURL, fileURLToPath, urlToHttpOptions } from "node:url";
import type { DebugConfig } from "../../types/config.js";
import type { VersionInfo, Capabilities } from "../../types/metadata.js";
import type {
  ThreadInfo,
  StackFrame,
  BreakpointInfo,
  Variable,
  DebugEvent,
} from "../../types/debug.js";
import {
  type EvalOptions,
  type EvalResult,
  type ExtendedBreakpointInfo,
  type ExpandedVariable,
  FeatureNames,
} from "../extended.js";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import { CdpTransport, escapeRegexSpecialChars } from "../../cdp/transport.js";
import { resolveCdpPort } from "./adapter.js";

/** A CDP RemoteObject as returned in evaluation/property results */
interface RemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  objectId?: string;
  className?: string;
}

/** A paused call frame from the Debugger.paused event */
interface CallFrame {
  callFrameId: string;
  functionName?: string;
  location: { scriptId: string; lineNumber: number; columnNumber: number };
  scopeChain?: Array<{ type?: string; object: RemoteObject }>;
}

/** Paused event payload */
interface PausedParams {
  callFrames?: CallFrame[];
  reason?: string;
  data?: RemoteObject & { description?: string };
  hitBreakpoints?: string[];
}

/** Internal breakpoint bookkeeping */
interface InternalBreakpoint {
  id: string;
  cdpId: string;
  location: string;
  enabled: boolean;
  hitCount: number;
  targetHitCount?: number;
  condition?: string;
}

const MAIN_THREAD_ID = "1";

/** Window used to suppress console output mirrored by the Log domain */
const OUTPUT_DEDUPE_MS = 500;

/**
 * CDP-based debug client for Node.js targets.
 */
export class CdpDebugClient {
  protected config: DebugConfig;
  protected transport: CdpTransport | null = null;
  protected connected = false;
  protected paused = false;
  protected pausedCallFrames: CallFrame[] = [];
  protected scriptUrls = new Map<string, string>();
  protected breakpointMap = new Map<string, InternalBreakpoint>();
  protected nextBreakpointId = 1;
  protected exceptionBreakpoints = new Set<string>(); // "all" | "uncaught"
  protected lastException: PausedParams["data"] | null = null;
  protected expectedPause = false;
  protected eventQueue: DebugEvent[] = [];
  /** Waiters woken when a new event is enqueued or the connection drops */
  private eventWaiters: Array<{ wake: () => void; timer: ReturnType<typeof setTimeout> }> = [];
  /** Active push consumer; non-null while a push consumer owns the events */
  private eventHandler: ((event: DebugEvent) => void) | null = null;
  /** Recent output seen through the Runtime domain, for cross-domain dedupe */
  private recentConsoleOutput = new Map<string, number>();
  /** Recent output seen through the Log domain, for cross-domain dedupe */
  private recentLogOutput = new Map<string, number>();
  /** Node version probed after connect (best effort); null until known */
  protected runtimeVersion: string | null = null;

  constructor(config: DebugConfig) {
    this.config = config;
  }

  // ==================== Lifecycle ====================

  async connect(): Promise<void> {
    if (this.connected) return;
    const cdpPort = resolveCdpPort(this.config);
    const transport = new CdpTransport(this.config.host, cdpPort, this.config.timeout);
    transport.onEvent("Debugger.paused", (p) => this.handlePaused(p));
    transport.onEvent("Debugger.resumed", () => this.handleResumed());
    transport.onEvent("Debugger.scriptParsed", (p) => this.handleScriptParsed(p));
    transport.onEvent("Log.entryAdded", (p) => this.handleLogEntry(p));
    transport.onEvent("Runtime.consoleAPICalled", (p) => this.handleConsoleApi(p));
    transport.onEvent("Runtime.executionContextDestroyed", () => {
      // Context gone: the target is exiting
    });
    try {
      await transport.connect();
      this.transport = transport;

      await transport.send("Runtime.enable");
      // The Log domain is not exposed by every node version; console output
      // is still captured via Runtime.consoleAPICalled.
      transport.sendIgnoreErrors("Log.enable");
      await transport.send("Debugger.enable", { maxScriptsCacheSize: 1e7 });
      await this.applyExceptionBreakpoints();
      this.connected = true;
      // Launch sessions: schedule the entry pause immediately so the target
      // freezes at the next statement boundary while breakpoints are being
      // configured. Without this a plain --inspect target may run to
      // completion before any breakpoint can be set.
      if (this.shouldPauseOnAttach()) {
        this.expectedPause = true;
        transport.sendIgnoreErrors("Debugger.pause");
      }
      // Best-effort runtime version probe for version(); never blocks or
      // fails connect.
      transport
        .send("Runtime.evaluate", { expression: "process.version", returnByValue: true })
        .then((resp) => {
          const result = resp["result"] as RemoteObject | undefined;
          if (result?.value != null) this.runtimeVersion = String(result.value);
        })
        .catch(() => {});
    } catch (err) {
      await transport.close().catch(() => {});
      this.transport = null;
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.connected && this.transport) {
      try {
        await this.transport.send("Debugger.disable");
      } catch {
        // Ignore
      }
    }
    this.connected = false;
    if (this.transport) {
      const transport = this.transport;
      this.transport = null;
      await transport.close();
    }
    this.wakeEventWaiters();
    this.paused = false;
    this.pausedCallFrames = [];
    this.breakpointMap.clear();
    this.exceptionBreakpoints.clear();
    this.eventQueue = [];
    this.scriptUrls.clear();
    this.lastException = null;
  }

  isConnected(): boolean {
    return this.connected && this.transport !== null && this.transport.isConnected();
  }

  private requireTransport(): CdpTransport {
    if (this.transport === null) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
      );
    }
    return this.transport;
  }

  // ==================== Metadata ====================

  async version(): Promise<VersionInfo> {
    return {
      protocolVersion: "CDP 1.3",
      runtimeName: "node",
      runtimeVersion: this.runtimeVersion ?? "N/A",
      description: "Node.js inspector (Chrome DevTools Protocol)",
    };
  }

  async capabilities(): Promise<Capabilities> {
    return {
      supportsVersion: true,
      supportsThreads: true,
      supportsStack: true,
      supportsLocals: true,
      supportsBreakpoints: true,
      supportsSuspend: true,
      supportsResume: true,
      supportsStep: true,
      supportsCont: true,
      supportsNext: true,
      supportsFinish: true,
      supportsEvents: true,
      supportsWatchMode: false,
      supportsStreaming: false,
    };
  }

  protocolName(): string {
    return "js-debug";
  }

  supportedLanguages(): string[] {
    return ["javascript", "typescript"];
  }

  async getTargetMetadata(): Promise<{
    executable: string;
    triple: string;
    numModules: number;
    numSections: number;
    numSymbols: number;
  }> {
    return {
      executable: "node",
      triple: "unknown",
      numModules: this.scriptUrls.size,
      numSections: 0,
      numSymbols: 0,
    };
  }

  // ==================== Thread Management ====================

  async threads(): Promise<ThreadInfo[]> {
    return [
      {
        id: MAIN_THREAD_ID,
        name: "MainThread",
        state: this.paused ? "suspended" : "running",
        status: this.paused ? "suspended" : "running",
        isSuspended: this.paused,
        isDaemon: false,
        priority: 0,
        createdAt: new Date(),
      },
    ];
  }

  async stack(_threadId: string): Promise<StackFrame[]> {
    return this.pausedCallFrames.map((frame, index) => ({
      id: String(index),
      location: this.scriptLocation(frame.location.scriptId, frame.location.lineNumber + 1),
      method: frame.functionName || "(anonymous)",
      line: frame.location.lineNumber + 1,
      isNative: false,
    }));
  }

  async threadState(_threadId: string): Promise<string> {
    return this.paused ? "suspended" : "running";
  }

  // ==================== Execution Control ====================

  async suspend(_threadId?: string): Promise<void> {
    if (!this.isConnected()) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
      );
    }
    if (this.paused) return;
    this.expectedPause = true;
    await this.requireTransport().send("Debugger.pause");
  }

  async resume(_threadId?: string): Promise<void> {
    if (!this.isConnected()) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
      );
    }
    if (!this.paused) return;
    this.paused = false;
    this.pausedCallFrames = [];
    this.lastException = null;
    await this.requireTransport().send("Debugger.resume");
  }

  async stepInto(_threadId: string): Promise<void> {
    await this.stepCommand("Debugger.stepInto");
  }

  async stepOver(_threadId: string): Promise<void> {
    await this.stepCommand("Debugger.stepOver");
  }

  async stepOut(_threadId: string): Promise<void> {
    await this.stepCommand("Debugger.stepOut");
  }

  /**
   * Shared guard for step commands: connection and paused-state checks
   * produce typed errors instead of raw CDP failures.
   */
  private async stepCommand(method: string): Promise<void> {
    if (!this.isConnected()) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
      );
    }
    if (!this.paused) {
      throw new APIError(
        ErrorType.CommandError,
        ErrorCodes.ProtocolError,
        "Cannot step while the target is running; pause or hit a breakpoint first",
      );
    }
    await this.requireTransport().send(method);
  }

  // ==================== Breakpoint Management ====================

  async setBreakpoint(
    location: string,
    condition?: string,
    type?: "line" | "method-entry" | "method-exit" | "exception" | string,
    hitCount?: number,
  ): Promise<string> {
    if (!this.isConnected()) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
      );
    }

    if (type === "exception") {
      const filter = this.resolveExceptionFilter(location || "uncaught");
      this.exceptionBreakpoints.add(filter);
      await this.applyExceptionBreakpoints();
      const bpId = `exception_bp_${this.nextBreakpointId++}`;
      this.breakpointMap.set(bpId, {
        id: bpId,
        cdpId: "",
        location,
        enabled: true,
        hitCount: 0,
        condition,
      });
      return bpId;
    }

    const { sourcePath, line } = parseLocation(location);
    const url = pathToFileURL(path.resolve(sourcePath)).href;
    const urlRegex = `^${escapeRegexSpecialChars(url)}$`;
    // Conditions are evaluated client-side (see handlePaused): some V8/CDP
    // combinations silently skip conditional breakpoints, so we do not pass
    // the condition to the debugger and instead re-evaluate on each hit.
    const response = await this.requireTransport().send("Debugger.setBreakpointByUrl", {
      urlRegex,
      lineNumber: line - 1,
      columnNumber: 0,
    });
    const cdpId = String(response["breakpointId"] ?? "");
    const bpId = `bp_${this.nextBreakpointId++}`;
    this.breakpointMap.set(bpId, {
      id: bpId,
      cdpId,
      location: `${sourcePath}:${line}`,
      enabled: true,
      hitCount: 0,
      ...(hitCount && hitCount > 0 ? { targetHitCount: Math.floor(hitCount) } : {}),
      ...(condition ? { condition } : {}),
    });
    return bpId;
  }

  async removeBreakpoint(id: string): Promise<void> {
    const bp = this.breakpointMap.get(id);
    if (!bp) return;
    this.breakpointMap.delete(id);
    if (bp.cdpId && this.transport) {
      await this.transport.send("Debugger.removeBreakpoint", { breakpointId: bp.cdpId }).catch(
        () => {},
      );
      return;
    }
    // Exception breakpoint: clear the filter when the last one is removed
    if (this.exceptionBreakpoints.size > 0) {
      this.exceptionBreakpoints.clear();
      await this.applyExceptionBreakpoints();
    }
  }

  async clearBreakpoints(): Promise<void> {
    if (this.transport) {
      for (const bp of this.breakpointMap.values()) {
        if (bp.cdpId) {
          await this.transport
            .send("Debugger.removeBreakpoint", { breakpointId: bp.cdpId })
            .catch(() => {});
        }
      }
    }
    this.breakpointMap.clear();
    const hadExceptionBps = this.exceptionBreakpoints.size > 0;
    this.exceptionBreakpoints.clear();
    if (hadExceptionBps) {
      await this.applyExceptionBreakpoints();
    }
  }

  async breakpoints(): Promise<BreakpointInfo[]> {
    return Array.from(this.breakpointMap.values()).map((bp) => ({
      id: bp.id,
      location: bp.location,
      enabled: bp.enabled,
      hitCount: bp.hitCount,
      ...(bp.condition ? { condition: bp.condition } : {}),
      ...(bp.targetHitCount ? { hitCondition: `=${bp.targetHitCount}` } : {}),
    }));
  }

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
    // Enable breakpoint re-creation keeps the client-side condition too
    if (bp.cdpId) {
      // Re-create the CDP breakpoint from the recorded location
      const { sourcePath, line } = parseLocation(bp.location);
      const url = pathToFileURL(path.resolve(sourcePath)).href;
      const response = await this.requireTransport().send("Debugger.setBreakpointByUrl", {
        urlRegex: `^${escapeRegexSpecialChars(url)}$`,
        lineNumber: line - 1,
        columnNumber: 0,
      });
      bp.cdpId = String(response["breakpointId"] ?? "");
    } else {
      this.exceptionBreakpoints.add("uncaught");
      await this.applyExceptionBreakpoints();
    }
    bp.enabled = true;
  }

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
    if (bp.cdpId && this.transport) {
      await this.transport
        .send("Debugger.removeBreakpoint", { breakpointId: bp.cdpId })
        .catch(() => {});
      bp.cdpId = "";
    } else {
      this.exceptionBreakpoints.clear();
      await this.applyExceptionBreakpoints();
    }
    bp.enabled = false;
  }

  async getBreakpointInfo(id: string): Promise<ExtendedBreakpointInfo> {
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
      hitCount: bp.hitCount,
      ignoreCount: 0,
      condition: bp.condition ?? null,
    };
  }

  // ==================== Variable Inspection ====================

  async locals(_threadId: string, frameIndex: number): Promise<Variable[]> {
    const frame = this.pausedCallFrames[frameIndex];
    if (!frame?.scopeChain) return [];
    const localScope =
      frame.scopeChain.find((s) => s.type === "local") ?? frame.scopeChain[0];
    if (!localScope?.object?.objectId) return [];
    return this.getPropertiesAsVariables(localScope.object.objectId);
  }

  async fields(objectId: string): Promise<Variable[]> {
    if (!objectId || objectId === "0") return [];
    return this.getPropertiesAsVariables(objectId);
  }

  async setField(objectId: string, fieldId: string, value: unknown): Promise<void> {
    if (!objectId || objectId === "0") {
      throw new APIError(
        ErrorType.InternalError,
        ErrorCodes.NotImplemented,
        "setField requires a valid object id",
      );
    }
    await this.requireTransport().send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: "function(name, val) { this[name] = val; }",
      arguments: [{ value: fieldId }, { value: value as never }],
      returnByValue: true,
    });
  }

  // ==================== Expression Evaluation ====================

  async eval(
    expression: string,
    _threadId: string,
    frameIndex: number,
    _options?: EvalOptions,
  ): Promise<EvalResult> {
    const frame = this.pausedCallFrames[frameIndex];
    if (!frame) {
      throw new APIError(
        ErrorType.InternalError,
        ErrorCodes.NotImplemented,
        "No paused call frame found for expression evaluation",
      );
    }
    const response = await this.requireTransport().send("Debugger.evaluateOnCallFrame", {
      callFrameId: frame.callFrameId,
      expression,
      returnByValue: false,
    });
    const result = response["result"] as RemoteObject | undefined;
    return {
      value: result?.description ?? String(result?.value ?? null),
      type: result?.type ?? "unknown",
    };
  }

  async jsEval(expression: string, context: "repl" | "hover" | "watch" = "repl"): Promise<{ result: string; type: string }> {
    if (!this.isConnected()) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
      );
    }
    // "repl"/"hover"/"watch" are UI-level evaluation contexts; CDP expects a
    // numeric executionContextId here, which we do not track, so the context
    // selection is not forwarded to Runtime.evaluate.
    void context;
    const response = await this.requireTransport().send("Runtime.evaluate", {
      expression,
      returnByValue: false,
    });
    const result = response["result"] as RemoteObject | undefined;
    return {
      result: result?.description ?? String(result?.value ?? ""),
      type: result?.type ?? "unknown",
    };
  }

  async getRuntimeInfo(): Promise<{ runtime: string; version: string; description: string }> {
    try {
      const response = await this.requireTransport().send("Runtime.evaluate", {
        expression: "process.version",
        returnByValue: true,
      });
      const result = response["result"] as RemoteObject | undefined;
      const version = String(result?.value ?? "unknown");
      return { runtime: "node", version, description: `Node.js ${version}` };
    } catch {
      return { runtime: "unknown", version: "unknown", description: "Could not determine runtime info" };
    }
  }

  // ==================== Extended Features ====================

  async expandVariable(
    objectId: string,
    depth: number = 1,
    maxChildren: number = 50,
  ): Promise<ExpandedVariable[]> {
    if (!objectId || objectId === "0") return [];
    const response = await this.requireTransport().send("Runtime.getProperties", {
      objectId,
      ownProperties: true,
    });
    const result = (response["result"] as Array<{
      name?: string;
      value?: RemoteObject;
    }>) ?? [];
    const out: ExpandedVariable[] = [];
    for (const item of result.slice(0, maxChildren)) {
      if (!item.name || item.name.startsWith("__")) continue;
      const parsed = this.parseRemoteObject(item.value);
      const entry: ExpandedVariable = {
        name: item.name,
        type: parsed.type,
        value: String(parsed.value),
        isPrimitive: parsed.isPrimitive,
        isNull: parsed.isNull,
      };
      if (!entry.isPrimitive && parsed.objectId && depth > 1) {
        entry.objectId = parsed.objectId;
        entry.children = await this.expandVariable(parsed.objectId, depth - 1, maxChildren);
      }
      out.push(entry);
    }
    return out;
  }

  supportsFeature(feature: string): boolean {
    const supported = new Set([
      FeatureNames.Eval,
      FeatureNames.EnableDisableBreakpoint,
      FeatureNames.ExtendedBreakpointInfo,
      FeatureNames.TypeInfo,
      FeatureNames.TargetMetadata,
      FeatureNames.ExpandVariable,
      FeatureNames.SymbolInfo,
    ]);
    return supported.has(feature as never);
  }

  async exceptionInfo(_threadId: string): Promise<{
    id: number;
    description: string;
    breakMode: string;
    details?: { message?: string; typeName?: string; stackTrace?: string };
  }> {
    const data = this.lastException;
    return {
      id: 0,
      description: data?.description ?? "",
      breakMode: "unhandled",
      details: data
        ? {
            typeName: data.subtype,
            message: data.description,
          }
        : undefined,
    };
  }

  // ==================== Event Handling ====================

  async waitForEvent(timeout?: number): Promise<DebugEvent | null> {
    const startTime = Date.now();
    const effectiveTimeout = timeout ?? this.config.timeout;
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

  /**
   * Wait for the next stop-type event (breakpoint/step/pause/exception/
   * stopped/terminated), skipping output and state chatter. Skipped events
   * are preserved in their original order for later waitForEvent consumers.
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
      this.eventQueue.unshift(...skipped);
      return event;
    }
    this.eventQueue.unshift(...skipped);
    return null;
  }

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
   * Resolve when the event queue changes (event enqueued, connection closed)
   * or the timeout expires. The promise carries no payload: waiters must
   * re-check queue state after waking.
   */
  private waitForEventChange(timeoutMs: number): Promise<void> {
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiter = {
        wake: () => {
          clearTimeout(waiter.timer);
          const index = this.eventWaiters.indexOf(waiter);
          if (index >= 0) this.eventWaiters.splice(index, 1);
          resolve();
        },
        timer: setTimeout(() => {}, 0) as ReturnType<typeof setTimeout>,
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

  // ==================== Event Handlers ====================

  private async handlePaused(params: Record<string, unknown>): Promise<void> {
    const p = params as unknown as PausedParams;
    this.pausedCallFrames = p.callFrames ?? [];
    this.paused = true;
    const reason = (p.reason ?? "other").toLowerCase();

    // Node reports breakpoint hits with reason "other" but a populated
    // hitBreakpoints list; treat that as a breakpoint stop.
    const isBreakpointHit =
      reason === "breakpoint" ||
      (reason === "other" &&
        Array.isArray(p.hitBreakpoints) &&
        p.hitBreakpoints.length > 0);

    // Hit-count and condition simulation: resume automatically until the
    // target hit count is reached or the condition evaluates to true.
    if (isBreakpointHit && Array.isArray(p.hitBreakpoints)) {
      for (const cdpBpId of p.hitBreakpoints) {
        for (const bp of this.breakpointMap.values()) {
          if (bp.cdpId !== cdpBpId) continue;
          bp.hitCount++;
          if (bp.targetHitCount && bp.hitCount < bp.targetHitCount) {
            this.transport?.sendIgnoreErrors("Debugger.resume");
            return;
          }
          if (bp.condition && this.pausedCallFrames[0]) {
            const satisfied = await this.evaluateCondition(
              this.pausedCallFrames[0].callFrameId,
              bp.condition,
            );
            if (!satisfied) {
              this.transport?.sendIgnoreErrors("Debugger.resume");
              return;
            }
          }
        }
      }
    }

    if (reason === "exception" || reason === "promiserejection") {
      this.lastException = p.data ?? null;
    }

    const type = this.expectedPause && !isBreakpointHit ? "pause" : isBreakpointHit ? "breakpoint" : this.mapStopReason(reason);
    this.expectedPause = false;
    this.enqueueEvent({
      type,
      threadId: MAIN_THREAD_ID,
      location: this.pausedCallFrames[0]
        ? this.scriptLocation(
            this.pausedCallFrames[0].location.scriptId,
            this.pausedCallFrames[0].location.lineNumber + 1,
          )
        : reason,
      timestamp: new Date(),
      data: params,
    });
  }

  /**
   * Evaluate a breakpoint condition on the paused call frame.
   * @param callFrameId - Paused frame to evaluate in
   * @param condition - Condition expression
   * @returns True when the condition holds (or evaluation fails: fail-open)
   */
  private async evaluateCondition(callFrameId: string, condition: string): Promise<boolean> {
    if (!this.transport) return true;
    try {
      const response = await this.transport.send("Debugger.evaluateOnCallFrame", {
        callFrameId,
        expression: condition,
        returnByValue: true,
      });
      const result = response["result"] as { value?: unknown } | undefined;
      const value = result?.value;
      return value === true || value === "true" || value === 1;
    } catch {
      // Condition evaluation failed: fail open and stop
      return true;
    }
  }

  private handleResumed(): void {
    this.paused = false;
    this.pausedCallFrames = [];
    this.lastException = null;
    this.enqueueEvent({
      type: "state",
      threadId: MAIN_THREAD_ID,
      location: "continued",
      timestamp: new Date(),
    });
  }

  private handleScriptParsed(params: Record<string, unknown>): void {
    const scriptId = String(params["scriptId"] ?? "");
    const url = String(params["url"] ?? "");
    if (scriptId && url) {
      this.scriptUrls.set(scriptId, url);
    }
  }

  private handleLogEntry(params: Record<string, unknown>): void {
    const entry = params["entry"] as { source?: string; text?: string; level?: string } | undefined;
    if (!entry?.text) return;
    const stream = entry.source === "stderr" ? "stderr" : "stdout";
    this.enqueueOutput(entry.text, stream, "log");
  }

  private handleConsoleApi(params: Record<string, unknown>): void {
    const args = (params["args"] as RemoteObject[] | undefined) ?? [];
    const text = args.map((a) => a.description ?? String(a.value ?? "")).join(" ");
    if (!text) return;
    this.enqueueOutput(text, "stdout", "console");
  }

  /**
   * Enqueue output while suppressing the duplicate that Node emits through
   * both Runtime.consoleAPICalled and Log.entryAdded. Repeated lines from
   * the same domain are preserved.
   */
  private enqueueOutput(text: string, stream: "stdout" | "stderr", origin: "console" | "log"): void {
    const now = Date.now();
    const other = origin === "console" ? this.recentLogOutput : this.recentConsoleOutput;
    const own = origin === "console" ? this.recentConsoleOutput : this.recentLogOutput;

    for (const line of text.split(/\r?\n/)) {
      if (line.length === 0) continue;
      const key = `${stream}\u0000${line}`;
      const seenAt = other.get(key);
      if (seenAt !== undefined && now - seenAt <= OUTPUT_DEDUPE_MS) {
        continue;
      }
      own.set(key, now);
      this.enqueueEvent({
        type: "output",
        threadId: MAIN_THREAD_ID,
        location: stream,
        timestamp: new Date(),
        data: [line],
        stream,
      });
    }

    if (own.size > 200) {
      for (const [entryKey, at] of own) {
        if (now - at > OUTPUT_DEDUPE_MS) own.delete(entryKey);
      }
    }
  }

  // ==================== Helpers ====================

  private enqueueEvent(event: DebugEvent): void {
    if (this.eventHandler !== null) {
      // Consumer mode: the event belongs to the push consumer and must not
      // re-enter the queue. Consumer failures must not break the CDP event
      // pipeline.
      try {
        this.eventHandler(event);
      } catch {
        // Swallow consumer errors; the session keeps processing events.
      }
      return;
    }
    if (this.eventQueue.length >= 1000) {
      this.eventQueue.shift();
    }
    this.eventQueue.push(event);
    this.wakeEventWaiters();
  }

  private mapStopReason(reason: string): DebugEvent["type"] {
    if (reason === "exception" || reason === "promiserejection") return "exception";
    if (reason === "step") return "step";
    if (reason === "breakpoint") return "breakpoint";
    return "stopped";
  }

  private resolveExceptionFilter(requested: string): "all" | "uncaught" {
    const normalized = requested.toLowerCase();
    if (normalized === "all" || normalized === "raised" || normalized === "caught") {
      return "all";
    }
    return "uncaught";
  }

  private async applyExceptionBreakpoints(): Promise<void> {
    if (!this.transport) return;
    const state = this.exceptionBreakpoints.has("all")
      ? "all"
      : this.exceptionBreakpoints.has("uncaught")
        ? "uncaught"
        : "none";
    await this.transport.send("Debugger.setPauseOnExceptions", { state }).catch(() => {});
  }

  private scriptLocation(scriptId: string, line: number): string {
    const url = this.scriptUrls.get(scriptId);
    if (!url) return `unknown:${line}`;
    try {
      return `${fileURLToPath(url)}:${line}`;
    } catch {
      return `${url}:${line}`;
    }
  }

  /**
   * Whether to pause the target right after attach ("entry pause").
   * Launch sessions (program configured and launch not disabled) pause by
   * default so breakpoints can be configured before the program runs;
   * attach sessions connect without pausing. The `entryPause` config
   * overrides the default either way.
   */
  private shouldPauseOnAttach(): boolean {
    const cfg = this.config as Record<string, unknown>;
    if (cfg["entryPause"] === false) return false;
    if (cfg["entryPause"] === true) return true;
    return typeof cfg["program"] === "string" && cfg["launch"] !== false;
  }

  private async getPropertiesAsVariables(objectId: string): Promise<Variable[]> {
    const response = await this.requireTransport().send("Runtime.getProperties", {
      objectId,
      ownProperties: true,
    });
    const result = (response["result"] as Array<{ name?: string; value?: RemoteObject }>) ?? [];
    const out: Variable[] = [];
    for (const item of result) {
      if (!item.name || item.name.startsWith("__")) continue;
      const parsed = this.parseRemoteObject(item.value);
      out.push({
        name: item.name,
        type: parsed.type,
        value: parsed.value,
        isPrimitive: parsed.isPrimitive,
        isNull: parsed.isNull,
        ...(parsed.objectId ? { objectId: parsed.objectId } : {}),
      });
    }
    return out;
  }

  private parseRemoteObject(obj: RemoteObject | undefined): {
    value: unknown;
    type: string;
    isPrimitive: boolean;
    isNull: boolean;
    objectId?: string;
  } {
    if (!obj) {
      return { value: null, type: "unknown", isPrimitive: true, isNull: true };
    }
    const isNull =
      obj.subtype === "null" ||
      obj.value === null ||
      obj.type === "undefined" ||
      (obj.type === "object" && obj.subtype === "undefined");
    const isPrimitive = obj.type !== "object" || isNull;
    let value: unknown;
    if (isNull) {
      value = null;
    } else if (obj.type === "object") {
      value = obj.description ?? obj.className ?? "Object";
    } else {
      value = obj.value;
    }
    return {
      value,
      type: obj.type ?? "unknown",
      isPrimitive,
      isNull,
      ...(obj.objectId && !isNull ? { objectId: obj.objectId } : {}),
    };
  }
}

/** Split a "path:line" location, honoring Windows drive letters */
function parseLocation(location: string): { sourcePath: string; line: number } {
  const colonIndex = location.lastIndexOf(":");
  if (colonIndex === -1) {
    return { sourcePath: location, line: 1 };
  }
  const linePart = location.substring(colonIndex + 1);
  const line = Number.parseInt(linePart, 10);
  if (Number.isNaN(line)) {
    return { sourcePath: location, line: 1 };
  }
  return { sourcePath: location.substring(0, colonIndex), line };
}

// urlToHttpOptions is imported for parity with inspector options handling
void urlToHttpOptions;
