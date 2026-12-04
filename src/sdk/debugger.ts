/**
 * Debugger — Main SDK Class
 *
 * The primary entry point for programmatic debugging.
 * Provides a chainable, event-driven API over the existing protocol layer.
 *
 * @example
 * ```ts
 * // Connect and debug
 * const dbg = await Debugger.connect({ protocol: 'jdwp', port: 5005 });
 *
 * await dbg.breakpoint('com.example.App:42');
 * await dbg.continue();
 *
 * dbg.on('breakpoint', (event) => {
 *   console.log('Hit:', event.location);
 * });
 * ```
 */

import { SessionManager } from "../session/manager.js";
import type { AutoContext } from "../session/manager.js";
import type { DebugProtocol } from "../protocol/base.js";
import type { ExtendedDebugProtocol } from "../protocol/extended.js";
import type { EvalOptions, EvalResult, ExpandedVariable } from "../protocol/extended.js";
import type {
  DebugConfig,
  PartialDebugConfig,
} from "../types/config.js";
import { DebugConfigSchema } from "../types/config.js";
import type {
  ThreadInfo,
  StackFrame,
  BreakpointInfo,
  Variable,
  DebugEvent,
} from "../types/debug.js";
import { DebuggerEventEmitter } from "./events.js";
import type { SdkEventMap, WaitForStopOptions } from "./events.js";
import { createQuery } from "./query/index.js";
import type { QueryModule, VariableDetail } from "./query/index.js";
import { readSourceContext } from "./query/index.js";
import { createAssert } from "./assert/index.js";
import type { AssertModule } from "./assert/index.js";
import { createFormat } from "./format/index.js";
import type { FormatModule } from "./format/index.js";
import { supportsPerf } from "../perf/index.js";
import { createPerfClient } from "./perf/index.js";
import type { PerfClient } from "./perf/index.js";
import { ConfigBuilder } from "./config/builder.js";
import { OutputCollector } from "./output.js";
import type { OutputLine, OutputQueryOptions } from "./output.js";
import { normalizeAttachConfig, normalizeLaunchConfig, launchManagedTarget } from "./launch.js";
import type { AttachOptions, LaunchOptions } from "./launch.js";
import {
  DaemonClient,
  DaemonCommands,
  DaemonError,
  DaemonProtocolClient,
  remoteClientFactory,
  spawnDaemon,
} from "../daemon/index.js";
import type { RemoteSessionMeta, SessionCapabilities, TargetController } from "../daemon/index.js";
import { STOP_EVENT_TYPES } from "../daemon/eventBuffer.js";
import { resolveSocketPath } from "../ipc/index.js";

// ─── Watch Types ─────────────────────────────────────────────────────────────

/** Options for connecting through the daemon */
export interface DaemonConnectOptions {
  /** Start a daemon automatically when the endpoint is unavailable */
  autoStart?: boolean;
}

/** Options for variable/expression watching */
export interface WatchOptions {
  interval?: number;
  timeout?: number;
  threadId?: string;
  frameIndex?: number;
}

/** Handle returned by watchVariable/watchExpression for cancellation */
export interface WatchHandle {
  /** Cancel the watch */
  cancel(): void;
  /** Whether the watch is still active */
  active: boolean;
}

/** Options for breakpoint setting */
export interface BreakpointOptions {
  condition?: string;
  /** Stop on the Nth hit (protocol dependent) */
  hitCount?: number;
  type?:
    | "line"
    | "method-entry"
    | "method-exit"
    | "exception"
    | "field-access"
    | "field-modify"
    | "class-load"
    | "class-unload"
    | "thread-start"
    | "thread-death";
}

/** Options for disconnecting from a session */
export interface DisconnectOptions {
  /** Keep the daemon-hosted session alive (daemon mode only) */
  keepSession?: boolean;
  /** Stop an SDK-managed target process (default: true) */
  terminateTarget?: boolean;
}

/** Options for variable inspection */
export interface InspectOptions {
  threadId?: string;
  frameIndex?: number;
  depth?: number;
}

// ─── Debugger Main Class ─────────────────────────────────────────────────────

/**
 * High-level debugger client for programmatic debugging.
 *
 * Features:
 * - Chainable API: `Debugger.connect().breakpoint().continue()`
 * - Event-driven: subscribe to breakpoint, output, thread, state events
 * - Auto-context: mutation commands return full context
 * - Query module: rich data inspection with filtering
 */
export class Debugger {
  private manager: SessionManager;
  private _events = new DebuggerEventEmitter();
  private _query: QueryModule | null = null;
  private _assert: AssertModule | null = null;
  private _format: FormatModule | null = null;
  private _perf: PerfClient | null = null;
  private _config: DebugConfig;
  private _daemon: DaemonClient | null = null;
  private _capabilities: SessionCapabilities | undefined;
  private _connected = false;
  private _state: "connected" | "disconnected" | "running" | "paused" = "disconnected";
  private readonly _output = new OutputCollector();
  private _target: TargetController | null = null;
  private _targetPump: ReturnType<typeof setInterval> | null = null;

  // ─── Construction ───

  /**
   * Create a Debugger instance (not connected).
   * Use `connect()` or `Debugger.connect()` to establish a connection.
   */
  constructor(config: DebugConfig | PartialDebugConfig) {
    this._config = DebugConfigSchema.parse(config);
    this.manager = new SessionManager();
    this._events.setLifecycleHandler((event) => this.handleProtocolEvent(event));
  }

  /**
   * Create and connect a Debugger instance in one step.
   *
   * @param config - Debug configuration or protocol name string
   * @returns Connected Debugger instance
   *
   * @example
   * ```ts
   * const dbg = await Debugger.connect({ protocol: 'jdwp', port: 5005 });
   * const dbg2 = await Debugger.connect('jdwp'); // uses defaults
   * ```
   */
  static async connect(
    config: DebugConfig | PartialDebugConfig | string,
  ): Promise<Debugger> {
    const cfg =
      typeof config === "string"
        ? DebugConfigSchema.parse({ protocol: config })
        : DebugConfigSchema.parse(config);
    const dbg = new Debugger(cfg);
    await dbg.connect();
    return dbg;
  }

  /**
   * Create a Debugger using a ConfigBuilder.
   *
   * @example
   * ```ts
   * const dbg = await Debugger.from(builder => builder
   *   .protocol('jdwp')
   *   .port(5005)
   *   .host('127.0.0.1')
   * );
   * ```
   */
  static async from(
    configure: (builder: ConfigBuilder) => ConfigBuilder,
  ): Promise<Debugger> {
    const builder = new ConfigBuilder();
    const config = configure(builder).build();
    return Debugger.connect(config);
  }

  /**
   * Create a Debugger whose sessions are hosted by a persistent daemon.
   * Sessions survive across daemon client connections; events and state
   * live in the daemon process.
   *
   * @param config - Debug configuration or protocol name string
   * @param socketPath - Daemon socket path (defaults to CLI_DEBUGGER_SOCK or platform default)
   * @returns Connected Debugger instance
   *
   * @example
   * ```ts
   * const dbg = await Debugger.connectViaDaemon({ protocol: 'jdwp', port: 5005 });
   * ```
   */
  static async connectViaDaemon(
    config: DebugConfig | PartialDebugConfig | string,
    socketPath?: string,
    options?: DaemonConnectOptions,
  ): Promise<Debugger> {
    const cfg =
      typeof config === "string"
        ? DebugConfigSchema.parse({ protocol: config })
        : DebugConfigSchema.parse(config);
    const dbg = new Debugger(cfg);
    await dbg.useDaemon(socketPath, options);
    await dbg.connect();
    return dbg;
  }

  /**
   * Start a target process and connect to it.
   *
   * The SDK owns the spawned process: it is stopped by `terminate()` or by
   * `disconnect()` unless `terminateTarget: false` is passed.
   *
   * @param options - Launch options (program, protocol, args, ...)
   * @returns Connected Debugger instance
   *
   * @example
   * ```ts
   * const dbg = await Debugger.launch({ program: "app.py", args: ["--debug"] });
   * const stop = await dbg.waitForStop();
   * ```
   */
  static async launch(options: LaunchOptions): Promise<Debugger> {
    const config = normalizeLaunchConfig(options);
    const dbg = new Debugger(config);
    const target = await launchManagedTarget(config);
    dbg._target = target;

    try {
      await dbg.connect();
    } catch (err) {
      if (target !== null) {
        await target.stop().catch(() => {});
      }
      throw err;
    }

    dbg.startTargetOutputPump();
    return dbg;
  }

  /**
   * Attach to an already running debug endpoint (or process).
   *
   * @param options - Attach options (protocol, host, port, pid, ...)
   * @returns Connected Debugger instance
   *
   * @example
   * ```ts
   * const dbg = await Debugger.attach({ protocol: "lldb", pid: 1234, target: "./app" });
   * ```
   */
  static async attach(options: AttachOptions): Promise<Debugger> {
    const config = normalizeAttachConfig(options);
    const dbg = new Debugger(config);
    await dbg.connect();
    return dbg;
  }

  // ─── Connection Management ───

  /**
   * Route all sessions through a persistent debug daemon.
   * Must be called before `connect()`.
   * @param socketPath - Daemon socket path (defaults to CLI_DEBUGGER_SOCK or platform default)
   */
  async useDaemon(socketPath?: string, options?: DaemonConnectOptions): Promise<this> {
    if (this._connected) {
      throw new Error("Already connected");
    }
    if (this._daemon) {
      return this;
    }
    try {
      this._daemon = await DaemonClient.connect(socketPath);
    } catch (err) {
      if (!options?.autoStart) throw err;
      if (err instanceof DaemonError && err.code === "protocol_mismatch") throw err;
      await spawnDaemon(resolveSocketPath(socketPath));
      this._daemon = await DaemonClient.connect(socketPath);
    }
    this.manager.setClientFactory(remoteClientFactory(this._daemon));
    if (this._perf !== null) {
      this._perf.useDaemon(this._daemon);
    }
    return this;
  }

  /**
   * Attach to a session that already lives in the daemon process.
   * Unlike `connectViaDaemon`, this does not create a new target session.
   * @param sessionId - Daemon session ID
   * @param socketPath - Daemon socket path
   */
  async attachDaemonSession(
    sessionId: string,
    socketPath?: string,
    options?: DaemonConnectOptions,
  ): Promise<this> {
    if (this._connected) {
      throw new Error("Already connected");
    }
    await this.useDaemon(socketPath, options);
    if (!this._daemon) {
      throw new Error("Daemon connection is not available");
    }
    const meta = (await this._daemon.request(
      DaemonCommands.attach,
      { sessionId },
      sessionId,
    )) as RemoteSessionMeta;
    const client = new DaemonProtocolClient(this._daemon, meta);
    this.manager.registerSession(
      client,
      meta.config ?? this._config,
      meta.sessionId,
      {
        activeThreadId: meta.activeThreadId,
        activeFrameIndex: meta.activeFrameIndex,
      },
    );
    if (meta.config) this._config = meta.config;
    this._capabilities = meta.capabilities;
    this._connected = true;
    this._state = "paused";
    this._events.startPolling(client);
    return this;
  }

  /**
   * Connect to the debug target.
   * The config was provided at construction time.
   */
  async connect(): Promise<this> {
    if (this._connected) {
      throw new Error("Already connected");
    }
    const sessionId = await this.manager.createSession(this._config);
    const session = this.manager.getSession(sessionId);
    if (!session) {
      throw new Error("Failed to create session");
    }
    this._connected = true;
    this._state = "paused";
    this._events.startPolling(session.client);
    return this;
  }

  /**
   * Disconnect from the debug target.
   *
   * By default an SDK-managed target is stopped as part of disconnecting.
   * Pass `terminateTarget: false` to leave the target running.
   */
  async disconnect(options?: DisconnectOptions): Promise<void> {
    try {
      if (this._connected) {
        this._events.stopPolling();
        const keepRemote = options?.keepSession === true && this._daemon !== null;
        if (keepRemote && typeof this.manager.clearSessions === "function") {
          this.manager.clearSessions();
        } else {
          await this.manager.closeAllSessions();
        }
        if (typeof this.manager.clearClientFactory === "function") {
          this.manager.clearClientFactory();
        }
      }
    } finally {
      this._connected = false;
      this._state = "disconnected";
      this._daemon?.close();
      this._daemon = null;
      this.stopTargetOutputPump();
      await this.stopManagedTarget(options?.terminateTarget !== false);
    }
  }

  /**
   * Stop the SDK-managed target (if any) and close the session.
   */
  async terminate(): Promise<void> {
    await this.disconnect({ terminateTarget: true });
  }

  /**
   * Whether the debugger is currently connected.
   */
  get isConnected(): boolean {
    return this._connected;
  }

  /** Capabilities reported by the daemon for the attached session */
  get capabilities(): SessionCapabilities | undefined {
    return this._capabilities;
  }

  /**
   * Get the current connection state.
   */
  getState(): "connected" | "disconnected" | "running" | "paused" {
    return this._state;
  }

  /**
   * Get the debug configuration.
   */
  get config(): DebugConfig {
    return { ...this._config };
  }

  // ─── Stop Waiting ───

  /**
   * Wait for the next stop event (breakpoint, exception, step, pause).
   *
   * @param options - Wait options; by default only stops after the call count
   * @returns The stop event, or null on timeout/cancellation
   *
   * @example
   * ```ts
   * await dbg.continue();
   * const stop = await dbg.waitForStop({ timeout: 30_000 });
   * if (stop) console.log(stop.type, stop.location);
   * ```
   */
  async waitForStop(options?: WaitForStopOptions): Promise<DebugEvent | null> {
    if (!this._connected) {
      throw new Error("No active debug session");
    }
    return this._events.waitForStop(options);
  }

  // ─── Output ───

  /**
   * Query collected program output without removing it.
   * @param options - Filter/limit/clear options
   */
  output(options?: OutputQueryOptions): OutputLine[] {
    return this._output.query(options);
  }

  /**
   * Remove and return all collected program output.
   */
  drainOutput(): OutputLine[] {
    return this._output.drain();
  }

  /**
   * Clear the collected program output.
   */
  clearOutput(): void {
    this._output.clear();
  }

  // ─── Internal Helpers ───

  private handleProtocolEvent(event: DebugEvent): void {
    if (event.type === "output") {
      this._output.pushEvent(event);
      return;
    }
    if (event.type === "terminated" || event.type === "vm_death" || event.type === "exited") {
      this._state = "disconnected";
      return;
    }
    if (event.type === "state") {
      if (event.location === "continued") {
        this._state = "running";
      }
      return;
    }
    if (STOP_EVENT_TYPES.includes(event.type)) {
      this._state = "paused";
      if (event.threadId.length > 0) {
        this.manager.setActiveThread(event.threadId);
      }
    }
  }

  private startTargetOutputPump(): void {
    const target = this._target;
    if (
      target === null ||
      typeof target.drainOutput !== "function" ||
      this._targetPump !== null
    ) {
      return;
    }

    this._targetPump = setInterval(() => {
      this.drainTargetOutput();
    }, 100);
    this._targetPump.unref?.();
  }

  private drainTargetOutput(): void {
    const target = this._target;
    if (target === null) return;
    const lines = target.drainOutput?.() ?? [];
    for (const line of lines) {
      this._events.publish({
        type: "output",
        threadId: "",
        location: "output",
        timestamp: new Date(),
        data: [line.text],
        stream: line.stream,
        source: "target",
      });
    }
  }

  private stopTargetOutputPump(): void {
    if (this._targetPump !== null) {
      clearInterval(this._targetPump);
      this._targetPump = null;
    }
    this.drainTargetOutput();
  }

  private async stopManagedTarget(terminate: boolean): Promise<void> {
    const target = this._target;
    if (target === null) return;
    this._target = null;
    if (!terminate) return;
    try {
      await target.stop();
    } catch {
      // Target shutdown is best effort; session cleanup continues.
    }
  }

  private requireClient(): DebugProtocol {
    const client = this.manager.getCurrentClient();
    if (!client) {
      throw new Error("No active debug session");
    }
    return client;
  }

  private requireExtendedClient(): ExtendedDebugProtocol {
    const client = this.requireClient();
    const extended = client as ExtendedDebugProtocol;
    return extended;
  }

  private async resolveThreadId(threadId?: string): Promise<string> {
    if (threadId) {
      this.manager.setActiveThread(threadId);
      return threadId;
    }
    const active = this.manager.getActiveThread();
    if (active) return active;

    const client = this.requireClient();
    const threads = await client.threads();
    const firstThread = threads[0];
    if (firstThread === undefined) {
      throw new Error("No threads available");
    }
    const first = firstThread.id;
    this.manager.setActiveThread(first);
    return first;
  }

  private async buildAutoContext(
    threadId?: string,
    options?: {
      includeSource?: boolean;
      includeLocals?: boolean;
      includeStack?: boolean;
    },
  ): Promise<AutoContext> {
    const client = this.requireClient();
    const ctx: AutoContext = {};
    const tid = threadId ?? this.manager.getActiveThread();
    const opts = {
      includeSource: true,
      includeLocals: true,
      includeStack: true,
      ...options,
    };

    try {
      const threads = await client.threads();
      ctx.threads = threads;

      if (tid) {
        const currentThread = threads.find((t) => t.id === tid);
        if (currentThread) {
          ctx.thread = currentThread;
        }

        if (opts.includeStack) {
          const frames = await client.stack(tid);
          ctx.stack = frames;

          const topFrame = frames[0];
          if (topFrame) {
            ctx.location = {
              file: topFrame.location,
              line: topFrame.line,
              method: topFrame.method,
            };

            if (opts.includeLocals) {
              const frameIndex = this.manager.getActiveFrameIndex();
              ctx.locals = await client.locals(tid, frameIndex);
            }

            if (opts.includeSource && topFrame.location !== "<unknown>") {
              ctx.sourceContext = await readSourceContext(topFrame.location, topFrame.line, 5);
            }
          }
        }
      }
    } catch {
      // Partial context is fine
    }

    ctx.output = this._output.snapshot(200);
    return ctx;
  }

  // ─── Event System ───

  /**
   * Subscribe to a debug event.
   *
   * @example
   * ```ts
   * dbg.on('breakpoint', (event) => console.log(event.location));
   * dbg.on('output', (event) => console.log(event.data));
   * ```
   */
  on<K extends keyof SdkEventMap>(event: K, handler: SdkEventMap[K]): this;
  on(event: string, handler: (...args: unknown[]) => void): this;
  on(event: string, handler: (...args: unknown[]) => void): this {
    this._events.on(event, handler);
    return this;
  }

  /**
   * Unsubscribe from a debug event.
   */
  off<K extends keyof SdkEventMap>(event: K, handler: SdkEventMap[K]): this;
  off(event: string, handler: (...args: unknown[]) => void): this;
  off(event: string, handler: (...args: unknown[]) => void): this {
    this._events.off(event, handler);
    return this;
  }

  /**
   * Subscribe to a one-time debug event.
   */
  once<K extends keyof SdkEventMap>(event: K, handler: SdkEventMap[K]): this;
  once(event: string, handler: (...args: unknown[]) => void): this;
  once(event: string, handler: (...args: unknown[]) => void): this {
    this._events.once(event, handler);
    return this;
  }

  /**
   * Access the underlying event emitter for advanced use.
   */
  get events(): DebuggerEventEmitter {
    return this._events;
  }

  // ─── Execution Control ───

  /**
   * Continue execution of the target.
   * @param threadId - Specific thread to continue (defaults to active thread)
   * @returns Auto-context with current state
   */
  async continue(threadId?: string): Promise<AutoContext> {
    const client = this.requireClient();
    const tid = await this.resolveThreadId(threadId);
    await client.resume(tid);
    this._state = "running";
    return this.buildAutoContext(tid);
  }

  /**
   * Pause (suspend) execution of the target.
   * @param threadId - Specific thread to pause (defaults to all)
   * @returns Auto-context with current state
   */
  async pause(threadId?: string): Promise<AutoContext> {
    const client = this.requireClient();
    await client.suspend(threadId);
    this._state = "paused";
    const tid = threadId ?? this.manager.getActiveThread();
    return this.buildAutoContext(tid);
  }

  /**
   * Step into the current line.
   * @param threadId - Specific thread (defaults to active thread)
   * @returns Auto-context with current state
   */
  async stepInto(threadId?: string): Promise<AutoContext> {
    const client = this.requireClient();
    const tid = await this.resolveThreadId(threadId);
    await client.stepInto(tid);
    this._state = "paused";
    return this.buildAutoContext(tid);
  }

  /**
   * Step over the current line.
   * @param threadId - Specific thread (defaults to active thread)
   * @returns Auto-context with current state
   */
  async stepOver(threadId?: string): Promise<AutoContext> {
    const client = this.requireClient();
    const tid = await this.resolveThreadId(threadId);
    await client.stepOver(tid);
    this._state = "paused";
    return this.buildAutoContext(tid);
  }

  /**
   * Step out of the current function.
   * @param threadId - Specific thread (defaults to active thread)
   * @returns Auto-context with current state
   */
  async stepOut(threadId?: string): Promise<AutoContext> {
    const client = this.requireClient();
    const tid = await this.resolveThreadId(threadId);
    await client.stepOut(tid);
    this._state = "paused";
    return this.buildAutoContext(tid);
  }

  // ─── Breakpoint Management ───

  /**
   * Set a breakpoint.
   * @param location - Breakpoint location (e.g. "file.ts:42" or "com.example.App:42")
   * @param options - Optional breakpoint configuration
   * @returns Breakpoint ID
   *
   * @example
   * ```ts
   * const bpId = await dbg.breakpoint('com.example.App:42');
   * const bpId = await dbg.breakpoint('main.go:10', { condition: 'i > 5' });
   * ```
   */
  async breakpoint(
    location: string,
    options?: BreakpointOptions,
  ): Promise<string> {
    const client = this.requireClient();
    return client.setBreakpoint(location, options?.condition, options?.type, options?.hitCount);
  }

  /**
   * Get all breakpoints.
   */
  async breakpoints(): Promise<BreakpointInfo[]> {
    const client = this.requireClient();
    return client.breakpoints();
  }

  /**
   * Remove a breakpoint by ID.
   * @param id - Breakpoint ID
   */
  async removeBreakpoint(id: string): Promise<void> {
    const client = this.requireClient();
    await client.removeBreakpoint(id);
  }

  /**
   * Clear all breakpoints.
   */
  async clearBreakpoints(): Promise<void> {
    const client = this.requireClient();
    await client.clearBreakpoints();
  }

  /**
   * Enable a breakpoint by ID.
   * @param id - Breakpoint ID
   * @throws If the protocol does not support enable/disable breakpoint
   */
  async enableBreakpoint(id: string): Promise<void> {
    const client = this.requireExtendedClient();
    if (typeof client.enableBreakpoint !== "function") {
      throw new Error(
        `Enable/disable breakpoint is not supported by the '${this._config.protocol}' protocol`,
      );
    }
    await client.enableBreakpoint(id);
  }

  /**
   * Disable a breakpoint by ID.
   * @param id - Breakpoint ID
   * @throws If the protocol does not support enable/disable breakpoint
   */
  async disableBreakpoint(id: string): Promise<void> {
    const client = this.requireExtendedClient();
    if (typeof client.disableBreakpoint !== "function") {
      throw new Error(
        `Enable/disable breakpoint is not supported by the '${this._config.protocol}' protocol`,
      );
    }
    await client.disableBreakpoint(id);
  }

  // ─── Data Query ───

  /**
   * Get local variables for the current scope.
   * @param threadId - Thread ID (defaults to active thread)
   * @param frameIndex - Stack frame index (defaults to active frame)
   */
  async locals(threadId?: string, frameIndex?: number): Promise<Variable[]> {
    const client = this.requireClient();
    const tid = await this.resolveThreadId(threadId);
    const fi = frameIndex ?? this.manager.getActiveFrameIndex();
    return client.locals(tid, fi);
  }

  /**
   * Evaluate an expression in the debug target.
   * @param expression - Expression to evaluate
   * @param options - Evaluation options
   * @returns Evaluation result
   */
  async evaluate(
    expression: string,
    options?: EvalOptions,
  ): Promise<EvalResult> {
    const client = this.requireExtendedClient();
    const tid = await this.resolveThreadId();
    const frameIndex = this.manager.getActiveFrameIndex();

    if (typeof client.eval !== "function") {
      throw new Error(
        `Expression evaluation is not supported by the '${this._config.protocol}' protocol`,
      );
    }

    return client.eval(expression, tid, frameIndex, options);
  }

  /**
   * Inspect a variable in detail.
   * @param name - Variable name
   * @param options - Inspection options
   * @returns Variable details
   */
  async inspect(
    name: string,
    options?: InspectOptions,
  ): Promise<VariableDetail | undefined> {
    return this.query.variable(name, {
      threadId: options?.threadId,
      frameIndex: options?.frameIndex,
      depth: options?.depth,
    });
  }

  /**
   * Get the fields of an object handle.
   * @param objectId - Protocol-specific object handle
   */
  async fields(objectId: string): Promise<Variable[]> {
    return this.requireClient().fields(objectId);
  }

  /**
   * Recursively expand an object handle.
   * @param objectId - Protocol-specific object handle
   * @param depth - Maximum expansion depth (default: 1)
   */
  async expand(objectId: string, depth = 1): Promise<ExpandedVariable[]> {
    const client = this.requireExtendedClient();
    if (typeof client.expandVariable !== "function") {
      throw new Error(
        `Variable expansion is not supported by the '${this._config.protocol}' protocol`,
      );
    }
    return client.expandVariable(objectId, depth);
  }

  /**
   * Get all threads.
   */
  async threads(): Promise<ThreadInfo[]> {
    const client = this.requireClient();
    return client.threads();
  }

  /**
   * Get stack frames for a thread.
   * @param threadId - Thread ID (defaults to active thread)
   */
  async stack(threadId?: string): Promise<StackFrame[]> {
    const client = this.requireClient();
    const tid = await this.resolveThreadId(threadId);
    return client.stack(tid);
  }

  // ─── Query Module ───

  /**
   * Access the query module for rich data inspection.
   *
   * Provides methods like:
   * - `query.variable(name)` — get variable details
   * - `query.findVariable(pattern)` — search variables
   * - `query.thread(id)` — get thread info
   * - `query.stack(id, filter)` — filtered stack frames
   * - `query.sourceContext()` — source context
   * - `query.breakpoints(filter)` — filtered breakpoints
   * - `query.metadata()` — target metadata
   */
  get query(): QueryModule {
    if (!this._query) {
      this._query = createQuery(
        () => this.manager.getCurrentClient(),
        () => this.manager.getActiveThread(),
        () => this.manager.getActiveFrameIndex(),
      );
    }
    return this._query;
  }

  /**
   * Access the assert module for debugger automation testing.
   *
   * Provides timeout-based assertions:
   * - `assert.hitBreakpoint(id)` — wait for breakpoint hit
   * - `assert.variable(name, value)` — assert variable value
   * - `assert.paused()` — assert paused state
   * - `assert.topFrame(method)` — assert top stack frame
   *
   * @see createAssert for detailed API
   */
  get assert(): AssertModule {
    if (!this._assert) {
      this._assert = createAssert(this);
    }
    return this._assert;
  }

  /**
   * Access the format module for string-based debug data formatting.
   *
   * Provides methods to format variables, stack frames, threads, etc.
   * All methods return strings (no stdout side effects).
   *
   * @example
   * ```ts
   * const output = dbg.format.variables(await dbg.locals());
   * console.log(output);
   * ```
   */
  get format(): FormatModule {
    if (!this._format) {
      this._format = createFormat();
    }
    return this._format;
  }

  /**
   * Access the standalone performance client.
   * The client resolves its default target from the current debug
   * session hint and runs through the daemon when one is attached.
   *
   * @example
   * ```ts
   * const target = await dbg.perf.resolve();
   * const report = await dbg.perf.checkup(target);
   * ```
   */
  get perf(): PerfClient {
    if (!this._perf) {
      const sessionId = this.manager.getCurrentSessionId() ?? undefined;
      this._perf = createPerfClient({
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(this._daemon === null ? {} : { daemonClient: this._daemon }),
        resolveTargetHint: async () => {
          const client = this.manager.getCurrentClient();
          if (!client || !supportsPerf(client)) {
            return null;
          }
          return client.resolvePerfTargetHint?.() ?? null;
        },
      });
    }
    return this._perf;
  }

  // ─── Session Management ───

  /**
   * Switch the active thread.
   * @param threadId - Thread ID to switch to
   */
  useThread(threadId: string): this {
    this.manager.setActiveThread(threadId);
    return this;
  }

  /**
   * Switch the active stack frame.
   * @param frameIndex - Frame index to switch to
   */
  useFrame(frameIndex: number): this {
    this.manager.setActiveFrameIndex(frameIndex);
    return this;
  }

  /**
   * Get the active thread ID.
   */
  get activeThreadId(): string | undefined {
    return this.manager.getActiveThread();
  }

  /**
   * Get the active frame index.
   */
  get activeFrameIndex(): number {
    return this.manager.getActiveFrameIndex();
  }

  /**
   * Get session info.
   */
  get info(): { id: string | undefined; protocol: string; target: string } {
    const sessionInfo = this.manager.getCurrentSessionInfo();
    if (sessionInfo) {
      return {
        id: sessionInfo.id,
        protocol: sessionInfo.protocol,
        target: sessionInfo.target,
      };
    }
    return {
      id: undefined,
      protocol: this._config.protocol,
      target: `${this._config.host}:${this._config.port}`,
    };
  }

  // ─── Watch Mechanism ───

  /**
   * Watch a variable for changes.
   * The callback is invoked whenever the variable's value changes.
   *
   * @param name - Variable name to watch
   * @param callback - Called with the new value
   * @param options - Watch options (interval, timeout, etc.)
   * @returns A handle to cancel the watch
   *
   * @example
   * ```ts
   * const watch = await dbg.watchVariable('count', (value) => {
   *   console.log('count changed:', value);
   * });
   * // Later: watch.cancel();
   * ```
   */
  async watchVariable(
    name: string,
    callback: (newValue: unknown, oldValue: unknown) => void,
    options?: WatchOptions,
  ): Promise<WatchHandle> {
    let lastValue: unknown = undefined;

    return this.startWatch(
      async () => {
        const tid = options?.threadId ?? this.manager.getActiveThread();
        const frameIndex = options?.frameIndex ?? this.manager.getActiveFrameIndex();
        if (!tid) return;
        const locals = await this.requireClient().locals(tid, frameIndex);
        const variable = locals.find((v) => v.name === name);
        if (variable) {
          const newValue = variable.value;
          if (!Object.is(newValue, lastValue)) {
            const old = lastValue;
            lastValue = newValue;
            callback(newValue, old);
          }
        }
      },
      { interval: options?.interval ?? 200, timeout: options?.timeout ?? 30000 },
    );
  }

  /**
   * Watch an expression for changes.
   * Requires the protocol to support expression evaluation.
   *
   * @param expr - Expression to evaluate and watch
   * @param callback - Called with the evaluation result
   * @param options - Watch options
   * @returns A handle to cancel the watch
   */
  async watchExpression(
    expr: string,
    callback: (result: EvalResult, oldResult: EvalResult | undefined) => void,
    options?: WatchOptions,
  ): Promise<WatchHandle> {
    const client = this.requireExtendedClient();
    if (typeof client.eval !== "function") {
      throw new Error(
        `Expression evaluation is not supported by the '${this._config.protocol}' protocol`,
      );
    }

    let lastResult: EvalResult | undefined;
    return this.startWatch(
      async () => {
        const tid = options?.threadId ?? this.manager.getActiveThread();
        const frameIndex = options?.frameIndex ?? this.manager.getActiveFrameIndex();
        if (!tid) return;
        const evalFn = client.eval;
        if (evalFn === undefined) return;
        const result = await evalFn(expr, tid, frameIndex);
        const serialized = JSON.stringify(result.value);
        if (serialized !== JSON.stringify(lastResult?.value)) {
          const old = lastResult;
          lastResult = result;
          callback(result, old);
        }
      },
      { interval: options?.interval ?? 500, timeout: options?.timeout ?? 30000 },
    );
  }

  /**
   * Cancel a watch by handle.
   */
  unwatch(handle: WatchHandle): void {
    handle.cancel();
  }

  /**
   * Shared watch scaffolding: runs `poll` on an interval, ignores poll
   * errors (transient state during suspend/resume is expected), and
   * auto-expires after the configured timeout.
   */
  private startWatch(
    poll: () => Promise<void>,
    opts: { interval: number; timeout: number },
  ): WatchHandle {
    let active = true;
    let timer: ReturnType<typeof setInterval> | null = null;

    const wrappedPoll = async () => {
      if (!active) return;
      try {
        await poll();
      } catch {
        // Ignore poll errors
      }
    };

    timer = setInterval(wrappedPoll, opts.interval);

    if (opts.timeout > 0) {
      setTimeout(() => {
        if (active) {
          active = false;
          if (timer) clearInterval(timer);
        }
      }, opts.timeout);
    }

    return {
      cancel: () => {
        active = false;
        if (timer) clearInterval(timer);
      },
      get active() {
        return active;
      },
    };
  }
}

