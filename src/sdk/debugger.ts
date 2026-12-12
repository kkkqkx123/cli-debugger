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

import { inputError, commandError, connectionError, internalError, ErrorCodes } from "../protocol/errors.js";
import { DEFAULT_STOP_WAIT_TIMEOUT_MS } from "./constants.js";
import { SessionManager } from "../session/manager.js";
import type { AutoContext } from "../session/manager.js";
import type { DebugProtocol } from "../protocol/base.js";
import type { ExtendedDebugProtocol } from "../protocol/extended.js";
import type { EvalOptions, EvalResult, ExpandedVariable, TypeInfo, SymbolInfo, TargetMetadata, ThreadBatchInfo } from "../protocol/extended.js";
import type {
  DebugConfig,
  PartialDebugConfig,
} from "../types/config.js";
import { DebugConfigSchema, mapBreakpointLocationToRemote, sourceMapFromConfig } from "../types/config.js";
import type { VersionInfo, Capabilities } from "../types/metadata.js";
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
import { supportsPerf } from "../perf/capability.js";
import { createPerfClient } from "./perf/index.js";
import type { PerfClient } from "./perf/index.js";
import { ConfigBuilder } from "./config/builder.js";
import { resolveDebugConfig } from "./config/index.js";
import { OutputCollector } from "./output.js";
import type { OutputLine, OutputQueryOptions } from "./output.js";
import { normalizeAttachConfig, normalizeLaunchConfig, launchManagedTarget } from "./launch.js";
import type { AttachOptions, LaunchOptions } from "./launch.js";
import { formatLogpointMessage, extractTemplateTokens } from "./logpoint.js";
import type { LogpointOptions, LogpointHandle } from "./logpoint.js";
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
  /** Poll interval in milliseconds (default: 200 for variables, 500 for expressions) */
  intervalMs?: number;
  /**
   * Watch expiry timeout in milliseconds; <= 0 keeps the watch alive
   * indefinitely (default: 30000)
   */
  timeoutMs?: number;
  /** @deprecated Use `intervalMs`. Milliseconds; kept for backward compatibility. */
  interval?: number;
  /** @deprecated Use `timeoutMs`. Milliseconds; kept for backward compatibility. */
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

/** Options for continue-to-location */
export interface ContinueToOptions {
  /** Timeout for the stop wait in milliseconds (default: 30000) */
  timeoutMs?: number;
  /** @deprecated Use `timeoutMs`. Milliseconds; kept for backward compatibility. */
  timeout?: number;
  /** Optional breakpoint condition */
  condition?: string;
  /** Thread to continue (defaults to the active thread) */
  threadId?: string;
}

/** Serializable snapshot of a breakpoint for export/restore */
export interface SavedBreakpoint {
  location: string;
  condition?: string;
  hitCount?: number;
  enabled?: boolean;
}

/** Aggregated hit statistics for a breakpoint */
export interface BreakpointHitStat {
  id: string;
  location: string;
  hitCount: number;
  hitCondition?: string;
  enabled: boolean;
}

/** A single daemon/session listing entry surfaced by the SDK */
export interface SdkSessionInfo {
  id: string;
  protocol: string;
  target: string;
  status?: string;
  activeThreadId?: string;
  createdAt?: Date;
}

/** Options for data breakpoints */
export interface DataBreakpointOptions {
  condition?: string;
  hitCount?: number;
}

/** Options for symbol lookup (preferred over positional arguments) */
export interface SymbolQueryOptions {
  threadId?: string;
  frameIndex?: number;
  symbolName?: string;
  fuzzyMatch?: boolean;
}

/** Options for type information lookup (preferred over positional flags) */
export interface TypeInfoOptions {
  includeFields?: boolean;
  includeTemplateArgs?: boolean;
}

/** Options for local variable inspection (preferred over positional arguments) */
export interface LocalsOptions {
  threadId?: string;
  frameIndex?: number;
}

// ─── Debugger Main Class ─────────────────────────────────────────────────────

/**
 * High-level debugger client for programmatic debugging.
 *
 * Features:
 * - Async facade: mutation commands (`breakpoint`, `continue`, `step*`) are
 *   awaited and return their result (breakpoint ID / auto-context)
 * - Synchronous chainables: context setters and event subscriptions return
 *   `this` (`useThread`, `useFrame`, `on`, `off`, `once`, `setSourceContextLines`)
 * - Event-driven: subscribe to breakpoint, output, thread, state events
 * - Auto-context: mutation commands return full context
 * - Query module: rich data inspection with filtering
 * - Explicit resource management: `await using dbg = ...` disposes the
 *   session (and any SDK-managed target) via `Symbol.asyncDispose`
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
  /** Stop-event watermark captured before the most recent resume operation */
  private _stopWatermark: number | null = null;
  /** Serialization chain for logpoint hit handling */
  private _logpointChain: Promise<void> = Promise.resolve();
  /** Serialization chain for lifecycle operations (connect/disconnect/switch) */
  private _lifecycleChain: Promise<unknown> = Promise.resolve();
  private _daemonSocketPath: string | undefined;
  private _launchOptions: LaunchOptions | undefined;
  private _attachOptions: AttachOptions | undefined;
  private _sourceContextLines = 5;
  private readonly _logpoints = new Set<{
    handler: (event: DebugEvent) => void;
    handle: LogpointHandle;
  }>();

  // ─── Construction ───

  /**
   * Create a Debugger instance (not connected).
   * Use `connect()` or `Debugger.connect()` to establish a connection.
   */
  constructor(config: DebugConfig | PartialDebugConfig) {
    this._config = DebugConfigSchema.parse(config);
    const ctxLines = this._config["sourceContextLines"];
    if (typeof ctxLines === "number" && ctxLines >= 0) {
      this._sourceContextLines = Math.floor(ctxLines);
    }
    this.manager = new SessionManager();
    this._events.setLifecycleHandler((event) => this.handleProtocolEvent(event));
  }

  /**
   * Create and connect a Debugger instance in one step.
   *
   * @param config - Debug configuration or protocol name string.
   *   When omitted, the connection is resolved from the standard config chain
   *   (defaults → global config.toml → project .debugger.toml → DEBUGGER_* env)
   *   via {@link resolveDebugConfig}. Explicit configs take priority and are
   *   never partially merged with files or environment.
   * @returns Connected Debugger instance
   *
   * @example
   * ```ts
   * const dbg = await Debugger.connect({ protocol: 'jdwp', port: 5005 });
   * const dbg2 = await Debugger.connect('jdwp'); // uses defaults
   * const dbg3 = await Debugger.connect(); // resolves from files + DEBUGGER_* env
   * ```
   */
  static async connect(
    config?: DebugConfig | PartialDebugConfig | string,
  ): Promise<Debugger> {
    const cfg =
      config === undefined
        ? await resolveDebugConfig()
        : typeof config === "string"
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
   * @param config - Debug configuration or protocol name string.
   *   When omitted, the connection is resolved from the standard config chain
   *   (defaults → global config.toml → project .debugger.toml → DEBUGGER_* env)
   *   via {@link resolveDebugConfig}. Explicit configs take priority and are
   *   never partially merged with files or environment.
   * @param socketPath - Daemon socket path (defaults to CLI_DEBUGGER_SOCK or platform default)
   * @returns Connected Debugger instance
   *
   * @example
   * ```ts
   * const dbg = await Debugger.connectViaDaemon({ protocol: 'jdwp', port: 5005 });
   * const dbg2 = await Debugger.connectViaDaemon(); // resolves from files + DEBUGGER_* env
   * ```
   */
  static async connectViaDaemon(
    config?: DebugConfig | PartialDebugConfig | string,
    socketPath?: string,
    options?: DaemonConnectOptions,
  ): Promise<Debugger> {
    const cfg =
      config === undefined
        ? await resolveDebugConfig()
        : typeof config === "string"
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
    dbg._launchOptions = options;

    if (options.daemon !== undefined && options.daemon !== false) {
      const daemonOptions = typeof options.daemon === "object" ? options.daemon : {};
      await dbg.useDaemon(daemonOptions.socketPath, {
        autoStart: daemonOptions.autoStart,
      });
      try {
        await dbg.connect();
      } catch (err) {
        dbg._daemon?.close();
        dbg._daemon = null;
        throw err;
      }
      return dbg;
    }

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
    dbg._attachOptions = options;

    if (options.daemon !== undefined && options.daemon !== false) {
      const daemonOptions = typeof options.daemon === "object" ? options.daemon : {};
      await dbg.useDaemon(daemonOptions.socketPath, {
        autoStart: daemonOptions.autoStart,
      });
      try {
        await dbg.connect();
      } catch (err) {
        dbg._daemon?.close();
        dbg._daemon = null;
        throw err;
      }
      return dbg;
    }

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
      throw inputError(ErrorCodes.InvalidInput, "Already connected");
    }
    this._daemonSocketPath = socketPath;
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
    return this.runExclusive(() => this.doAttachDaemonSession(sessionId, socketPath, options));
  }

  private async doAttachDaemonSession(
    sessionId: string,
    socketPath?: string,
    options?: DaemonConnectOptions,
  ): Promise<this> {
    if (this._connected) {
      throw inputError(ErrorCodes.InvalidInput, "Already connected");
    }
    await this.useDaemon(socketPath, options);
    if (!this._daemon) {
      throw connectionError(ErrorCodes.ConnectionFailed, "Daemon connection is not available");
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
    this._state =
      meta.activeThreadId !== undefined && meta.activeThreadId.length > 0
        ? "paused"
        : "running";
    this._events.startPolling(client);
    return this;
  }

  /**
   * Connect to the debug target.
   * The config was provided at construction time.
   */
  async connect(): Promise<this> {
    return this.runExclusive(() => this.doConnect());
  }

  private async doConnect(): Promise<this> {
    if (this._connected) {
      throw inputError(ErrorCodes.InvalidInput, "Already connected");
    }
    const sessionId = await this.manager.createSession(this._config);
    const session = this.manager.getSession(sessionId);
    if (!session) {
      throw internalError(ErrorCodes.InternalError, "Failed to create session");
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
    return this.runExclusive(() => this.doDisconnect(options));
  }

  private async doDisconnect(options?: DisconnectOptions): Promise<void> {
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
      this.disposeLogpoints();
      this._stopWatermark = null;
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
   * Async disposable support (TC39 explicit resource management).
   *
   * Allows `await using dbg = await Debugger.launch(...)` so the session and
   * any SDK-managed target are always torn down when the scope exits,
   * matching {@link terminate}.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.disconnect({ terminateTarget: true });
  }

  /** Run a lifecycle operation exclusively; concurrent calls queue in order */
  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const tail = this._lifecycleChain.then(fn, fn);
    this._lifecycleChain = tail.catch(() => {});
    return tail;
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

  /** Number of source context lines included in automatic context output */
  get sourceContextLines(): number {
    return this._sourceContextLines;
  }

  /**
   * Configure how many source context lines are included in automatic context.
   * @param lines - Lines before and after the current line (>= 0)
   */
  setSourceContextLines(lines: number): this {
    if (!Number.isFinite(lines) || lines < 0) {
      throw inputError(ErrorCodes.InvalidInput, "sourceContextLines must be a non-negative number");
    }
    this._sourceContextLines = Math.floor(lines);
    return this;
  }

  // ─── Protocol Metadata ───

  /**
   * Get protocol/runtime version information.
   * Works in both direct and daemon-hosted modes.
   */
  async version(): Promise<VersionInfo> {
    return this.requireClient().version();
  }

  /**
   * Get protocol capabilities.
   *
   * Note: the `capabilities` getter returns daemon session capabilities
   * (output/launch/eventMode). This method returns the protocol's declared
   * `Capabilities` and is available in direct mode as well.
   */
  async protocolCapabilities(): Promise<Capabilities> {
    return this.requireClient().capabilities();
  }

  /**
   * Alias for {@link protocolCapabilities}.
   * @deprecated Use `protocolCapabilities()`. Removed in the next major version.
   */
  async getCapabilities(): Promise<Capabilities> {
    return this.protocolCapabilities();
  }

  // ─── Stop Waiting ───

  /**
   * Wait for the next stop event (breakpoint, exception, step, pause).
   *
   * By default the wait uses the watermark captured before the most recent
   * resume/stop-producing operation (continue, step, pause, breakpoint), so a
   * stop dispatched between that operation and this call is still matched.
   * Pass `since: "new"` for strict call-time semantics, or `since: "all"` to
   * receive the most recent buffered stop immediately. Logpoint hits never
   * surface here: they auto-continue and the wait continues to the next real
   * stop.
   *
   * @param options - Wait options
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
      throw commandError(ErrorCodes.ResourceNotFound, "No active debug session");
    }
    const opts = options ?? {};
    const watermark = this._stopWatermark;
    this._stopWatermark = null;
    if (this._daemon !== null) {
      return this.waitForStopViaDaemon(opts, watermark);
    }
    return this.waitForStopLocal(opts, watermark);
  }

  /**
   * Capture an event-buffer watermark before an operation that may stop the
   * target, so a subsequent waitForStop() cannot miss a stop dispatched or
   * buffered in between. Failures fall back to call-time semantics.
   */
  private async captureStopWatermark(): Promise<void> {
    if (this._daemon !== null) {
      if (typeof this._daemon.latestSeq !== "function") {
        this._stopWatermark = null;
        return;
      }
      try {
        const sessionId = this.manager.getCurrentSessionId() ?? undefined;
        this._stopWatermark = await this._daemon.latestSeq(sessionId);
      } catch {
        this._stopWatermark = null;
      }
      return;
    }
    this._stopWatermark = this._events.stopSequenceValue;
  }

  /** Whether the event is a logpoint hit (which must not surface as a stop) */
  private isLogpointHit(event: DebugEvent): boolean {
    if (event.type !== "breakpoint") return false;
    if (this._logpoints.size === 0) return false;
    for (const entry of this._logpoints) {
      if (entry.handle.location === event.location) return true;
    }
    return false;
  }

  /**
   * Wait for a stop through the daemon's event buffer.
   *
   * Uses an explicit watermark captured before the resume operation so
   * multiple consumers on the same session do not steal each other's events,
   * and so a stop buffered between resume and this call is still matched.
   * The wait can be cancelled through `options.signal`, which also cancels
   * the server-side await instead of leaving it hanging.
   */
  private async waitForStopViaDaemon(
    options: WaitForStopOptions,
    watermark: number | null,
  ): Promise<DebugEvent | null> {
    const daemon = this._daemon;
    if (daemon === null) {
      return this._events.waitForStop(options);
    }
    const sessionId = this.manager.getCurrentSessionId() ?? undefined;
    const timeout = options.timeoutMs ?? options.timeout ?? DEFAULT_STOP_WAIT_TIMEOUT_MS;
    const effectiveTimeout = timeout > 0 ? timeout : 24 * 60 * 60 * 1000;

    if (options.since === "all") {
      const result = (await daemon.awaitStop(
        effectiveTimeout,
        sessionId,
        undefined,
        "all",
        options.signal,
      )) as { seq: number; event: DebugEvent } | null;
      const event = result?.event ?? null;
      if (event !== null) {
        this.handleProtocolEvent(event);
      }
      return event;
    }

    // A captured watermark means a resume operation precedes this call and
    // the wait is relative to it. Without one, use strict call-time "new"
    // semantics so a bare waitForStop() never consumes the shared server
    // await cursor (which would let concurrent consumers steal events).
    const mode: "since" | "new" =
      options.since === "new" || watermark === null ? "new" : "since";
    let afterSeq = mode === "since" && watermark !== null ? watermark : undefined;
    const deadline = timeout > 0 ? Date.now() + timeout : Number.POSITIVE_INFINITY;

    for (;;) {
      const remaining = timeout > 0 ? deadline - Date.now() : effectiveTimeout;
      if (remaining <= 0) return null;
      const result = (await daemon.awaitStop(
        remaining,
        sessionId,
        afterSeq,
        mode,
        options.signal,
      )) as { seq: number; event: DebugEvent } | null;
      if (result === null) return null;
      if (options.ignoreLogpoints === true || !this.isLogpointHit(result.event)) {
        this.handleProtocolEvent(result.event);
        return result.event;
      }
      // Logpoint hit: keep waiting for the next real stop after it.
      afterSeq = result.seq;
    }
  }

  /**
   * Wait for a stop through the local event stream. The captured watermark
   * becomes the baseline so stops dispatched between the resume operation and
   * this call are still matched. Logpoint hits are filtered out: the wait
   * continues strictly after the hit's sequence number.
   */
  private async waitForStopLocal(
    options: WaitForStopOptions,
    watermark: number | null,
  ): Promise<DebugEvent | null> {
    if (options.since === "all") {
      return this._events.waitForStop({ since: "all" });
    }
    const strictNew = options.since === "new";
    const timeout = options.timeoutMs ?? options.timeout ?? DEFAULT_STOP_WAIT_TIMEOUT_MS;
    const deadline = timeout > 0 ? Date.now() + timeout : Number.POSITIVE_INFINITY;
    let remaining = timeout;
    let afterSeq: number | undefined =
      !strictNew && watermark !== null ? watermark : undefined;

    for (;;) {
      const result = await this._events.waitForStopWithSeq({
        timeout: remaining,
        since: "new",
        baseline: afterSeq,
        signal: options.signal,
      });
      if (result === null) return null;
      if (options.ignoreLogpoints === true || !this.isLogpointHit(result.event)) return result.event;
      afterSeq = result.seq;
      remaining = deadline - Date.now();
      if (remaining <= 0) return null;
    }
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
    if (event.type === "terminated" || event.type === "vmDeath" || event.type === "exited") {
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
      throw commandError(ErrorCodes.ResourceNotFound, "No active debug session");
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
      throw commandError(ErrorCodes.ResourceNotFound, "No threads available");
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
              ctx.sourceContext = await readSourceContext(
                topFrame.location,
                topFrame.line,
                this._sourceContextLines,
                sourceMapFromConfig(this._config as Record<string, unknown>),
              );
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
    await this.captureStopWatermark();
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
    await this.captureStopWatermark();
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
    await this.captureStopWatermark();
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
    await this.captureStopWatermark();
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
    await this.captureStopWatermark();
    await client.stepOut(tid);
    this._state = "paused";
    return this.buildAutoContext(tid);
  }

  /**
   * Continue until execution reaches `location`, then stop there.
   *
   * Implemented with a temporary breakpoint: set breakpoint, continue, wait
   * for the next stop, then always remove the temporary breakpoint.
   *
   * @param location - Target location (e.g. "app.py:42")
   * @param options - Optional condition/timeout/thread
   * @returns The stop event, or null on timeout
   */
  async continueTo(
    location: string,
    options?: ContinueToOptions,
  ): Promise<DebugEvent | null> {
    const breakpointId = await this.breakpoint(location, {
      condition: options?.condition,
    });
    try {
      await this.continue(options?.threadId);
      // The temporary breakpoint must not be filtered even when it shares a
      // location with an active logpoint.
      return await this.waitForStop({
        timeoutMs: options?.timeoutMs ?? options?.timeout ?? DEFAULT_STOP_WAIT_TIMEOUT_MS,
        ignoreLogpoints: true,
      });
    } finally {
      await this.removeBreakpoint(breakpointId).catch(() => {});
    }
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
    await this.captureStopWatermark();
    const remoteLocation = mapBreakpointLocationToRemote(location, sourceMapFromConfig(this._config as Record<string, unknown>));
    return client.setBreakpoint(remoteLocation, options?.condition, options?.type, options?.hitCount);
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
   * Convenience wrapper to set an exception breakpoint.
   * @param location - Exception location pattern (default "*" for protocol default)
   * @param options - Optional condition/hit count
   * @returns Breakpoint ID
   */
  async breakOnException(
    location = "*",
    options?: { condition?: string; hitCount?: number },
  ): Promise<string> {
    return this.breakpoint(location, {
      type: "exception",
      condition: options?.condition,
      hitCount: options?.hitCount,
    });
  }

  /**
   * Add a logpoint: a breakpoint that logs a rendered message and continues
   * instead of stopping.
   *
   * @param options - Logpoint options (location, message template, condition)
   * @returns Handle that can be cancelled
   */
  async addLogpoint(options: LogpointOptions): Promise<LogpointHandle> {
    const handler = (event: DebugEvent): void => {
      this.handleLogpointHit(options, event);
    };
    // Register before setting the breakpoint so a hit that lands between
    // breakpoint creation and listener registration is not lost.
    this._events.on("breakpoint", handler);
    let breakpointId: string;
    try {
      breakpointId = await this.breakpoint(options.location, {
        condition: options.condition,
        hitCount: options.hitCount,
      });
    } catch (err) {
      this._events.off("breakpoint", handler);
      throw err;
    }

    const handle: LogpointHandle = {
      breakpointId,
      location: options.location,
      message: options.message,
      cancel: async () => {
        this._events.off("breakpoint", handler);
        this._logpoints.delete(entry);
        await this.removeBreakpoint(breakpointId).catch(() => {});
      },
    };
    const entry = { handler, handle };
    this._logpoints.add(entry);
    return handle;
  }

  /**
   * Remove a logpoint by handle.
   * @deprecated Use `handle.cancel()` (same behavior). Removed in the next major version.
   */
  async removeLogpoint(handle: LogpointHandle): Promise<void> {
    await handle.cancel();
  }

  /**
   * Handle a logpoint hit: render the message into the output buffer and
   * auto-continue. Hit handling is serialized across logpoints so concurrent
   * hits cannot interleave evaluations against different threads, and the
   * continue is skipped when the target has already been resumed to avoid
   * double-continue between logpoints sharing a location.
   */
  private handleLogpointHit(options: LogpointOptions, event: DebugEvent): void {
    if (event.location !== options.location) return;

    const run = async (): Promise<void> => {
      const values: Record<string, unknown> = {};
      for (const token of extractTemplateTokens(options.message)) {
        try {
          const result = await this.evaluate(token);
          values[token] = result.value;
        } catch {
          values[token] = "<error>";
        }
      }

      const rendered = formatLogpointMessage(options.message, values);
      this._output.push(
        `[logpoint ${options.location}] ${rendered}`,
        "stdout",
        new Date(),
        "protocol",
      );

      if (this._state !== "paused") return;
      try {
        const threadId = event.threadId.length > 0 ? event.threadId : undefined;
        if (this._daemon !== null) {
          // The daemon serializes logpoint continues per session and folds
          // duplicates, so concurrent consumers cannot double-continue.
          await this._daemon.logpointContinue(threadId);
        } else {
          await this.continue(threadId);
        }
        this._state = "running";
      } catch {
        // Logpoint auto-continue is best effort.
      }
    };

    const tail = this._logpointChain.then(run, run);
    this._logpointChain = tail.catch(() => {});
  }

  /** Drop logpoint listeners without touching the (closing) protocol client. */
  private disposeLogpoints(): void {
    for (const entry of this._logpoints) {
      this._events.off("breakpoint", entry.handler);
    }
    this._logpoints.clear();
  }

  /**
   * Summarize hit counts for every breakpoint.
   */
  async breakpointHitCounts(): Promise<BreakpointHitStat[]> {
    const breakpoints = await this.breakpoints();
    return breakpoints.map((bp) => ({
      id: bp.id,
      location: bp.location,
      hitCount: bp.hitCount,
      hitCondition: bp.hitCondition,
      enabled: bp.enabled,
    }));
  }

  /**
   * Set a data breakpoint on a field.
   * @param field - Field expression/location understood by the protocol
   * @param access - Access kind to break on (default "write")
   * @param options - Optional condition/hit count
   */
  async dataBreakpoint(
    field: string,
    access: "read" | "write" | "readwrite" = "write",
    options?: DataBreakpointOptions,
  ): Promise<string> {
    const type = access === "read" ? "field-access" : "field-modify";
    return this.breakpoint(field, {
      type,
      condition: options?.condition,
      hitCount: options?.hitCount,
    });
  }

  /**
   * Export the current breakpoints as a serializable snapshot.
   */
  async exportBreakpoints(): Promise<SavedBreakpoint[]> {
    const breakpoints = await this.breakpoints();
    return breakpoints.map((bp) => ({
      location: bp.location,
      condition: bp.condition,
      hitCount: bp.hitCount,
      enabled: bp.enabled,
    }));
  }

  /**
   * Restore breakpoints from a previously exported snapshot.
   * Disabled entries are skipped.
   */
  async importBreakpoints(saved: SavedBreakpoint[]): Promise<void> {
    for (const bp of saved) {
      if (bp.enabled === false) continue;
      await this.breakpoint(bp.location, {
        condition: bp.condition,
        hitCount: bp.hitCount,
      });
    }
  }

  /**
   * Read historical events from the daemon's persistent buffer.
   * Only meaningful in daemon mode; returns [] otherwise.
   * @param since - Sequence watermark (default 0: all buffered events)
   */
  async replayEvents(since = 0): Promise<DebugEvent[]> {
    if (this._daemon === null) return [];
    const sessionId = this.manager.getCurrentSessionId() ?? undefined;
    const buffered = (await this._daemon.events(since, sessionId)) as Array<{
      seq: number;
      event: DebugEvent;
    }>;
    return buffered.map((item) => item.event);
  }

  /**
   * Whether the current protocol advertises reverse debugging support.
   * Probes `supportsFeature("reverse")` first and falls back to checking for
   * directly implemented `reverseContinue`/`stepBack` methods, so custom
   * clients without `supportsFeature` are still detected.
   */
  supportsReverseDebugging(): boolean {
    const client = this.manager.getCurrentClient();
    if (client === undefined) return false;
    const extended = client as ExtendedDebugProtocol;
    // Prefer the explicit capability probe: DAP subclasses inherit the
    // reverseContinue/stepBack methods regardless of adapter support, so a
    // method-presence fallback must only apply when supportsFeature is absent.
    if (typeof extended.supportsFeature === "function") {
      return extended.supportsFeature("reverse");
    }
    return typeof extended.reverseContinue === "function" ||
      typeof extended.stepBack === "function";
  }

  /**
   * Continue execution backwards to the previous stop position.
   * Requires the session to advertise reverse debugging support
   * (see {@link supportsReverseDebugging}).
   * @param threadId - Specific thread (defaults to active thread)
   * @returns Auto-context with current state
   * @throws CommandError when the session does not support reverse debugging
   */
  async reverseContinue(threadId?: string): Promise<AutoContext> {
    return this.runReverseStep("reverseContinue", threadId);
  }

  /**
   * Step backwards one line.
   * Requires the session to advertise reverse debugging support
   * (see {@link supportsReverseDebugging}).
   * @param threadId - Specific thread (defaults to active thread)
   * @returns Auto-context with current state
   * @throws CommandError when the session does not support reverse debugging
   */
  async stepBack(threadId?: string): Promise<AutoContext> {
    return this.runReverseStep("stepBack", threadId);
  }

  private async runReverseStep(
    method: "reverseContinue" | "stepBack",
    threadId?: string,
  ): Promise<AutoContext> {
    const client = this.requireClient();
    const extended = client as ExtendedDebugProtocol;
    const fn = extended[method];
    if (!this.supportsReverseDebugging() || typeof fn !== "function") {
      throw commandError(ErrorCodes.UnsupportedCommand, "Reverse debugging is not supported by this session");
    }
    const tid = await this.resolveThreadId(threadId);
    await this.captureStopWatermark();
    await fn.call(extended, tid);
    this._state = "paused";
    return this.buildAutoContext(tid);
  }

  /**
   * Enable a breakpoint by ID.
   * @param id - Breakpoint ID
   * @throws If the protocol does not support enable/disable breakpoint
   */
  async enableBreakpoint(id: string): Promise<void> {
    const client = this.requireExtendedClient();
    if (typeof client.enableBreakpoint === "function") {
      await client.enableBreakpoint(id);
      return;
    }
    const manager = this.manager as unknown as {
      enableBreakpoint?: (breakpointId: string) => Promise<void>;
    };
    if (typeof manager.enableBreakpoint === "function") {
      await manager.enableBreakpoint(id);
      return;
    }
    throw commandError(
      ErrorCodes.UnsupportedCommand,
      `Enable/disable breakpoint is not supported by the '${this._config.protocol}' protocol`,
    );
  }

  /**
   * Disable a breakpoint by ID.
   * @param id - Breakpoint ID
   * @throws If the protocol does not support enable/disable breakpoint
   */
  async disableBreakpoint(id: string): Promise<void> {
    const client = this.requireExtendedClient();
    if (typeof client.disableBreakpoint === "function") {
      await client.disableBreakpoint(id);
      return;
    }
    const manager = this.manager as unknown as {
      disableBreakpoint?: (breakpointId: string) => Promise<void>;
    };
    if (typeof manager.disableBreakpoint === "function") {
      await manager.disableBreakpoint(id);
      return;
    }
    throw commandError(
      ErrorCodes.UnsupportedCommand,
      `Enable/disable breakpoint is not supported by the '${this._config.protocol}' protocol`,
    );
  }

  // ─── Data Query ───

  /**
   * Get local variables for the current scope.
   * @param options - Thread and frame selection (defaults to active context)
   */
  async locals(options?: LocalsOptions): Promise<Variable[]>;
  /** @deprecated Use `locals(options)` */
  async locals(threadId?: string, frameIndex?: number): Promise<Variable[]>;
  async locals(
    optionsOrThreadId?: LocalsOptions | string,
    frameIndex?: number,
  ): Promise<Variable[]> {
    const client = this.requireClient();
    const isOptions = typeof optionsOrThreadId === "object";
    const threadId = isOptions ? optionsOrThreadId.threadId : optionsOrThreadId;
    const fi = isOptions ? optionsOrThreadId.frameIndex : frameIndex;
    const tid = await this.resolveThreadId(threadId);
    const resolvedFrame = fi ?? this.manager.getActiveFrameIndex();
    return client.locals(tid, resolvedFrame);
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
      throw commandError(
        ErrorCodes.UnsupportedCommand,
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
      throw commandError(
        ErrorCodes.UnsupportedCommand,
        `Variable expansion is not supported by the '${this._config.protocol}' protocol`,
      );
    }
    return client.expandVariable(objectId, depth);
  }

  /**
   * Get type information for a named type.
   * @param typeName - Type name reported by the target
   * @param options - Field/template-argument inclusion flags
   */
  async getTypeInfo(typeName: string, options?: TypeInfoOptions): Promise<TypeInfo>;
  /** @deprecated Use `getTypeInfo(typeName, options)` */
  async getTypeInfo(typeName: string, includeFields?: boolean, includeTemplateArgs?: boolean): Promise<TypeInfo>;
  async getTypeInfo(
    typeName: string,
    optionsOrIncludeFields?: TypeInfoOptions | boolean,
    includeTemplateArgs?: boolean,
  ): Promise<TypeInfo> {
    const client = this.requireExtendedClient();
    if (typeof client.getTypeInfo !== "function") {
      throw commandError(
        ErrorCodes.UnsupportedCommand,
        `Type information is not supported by the '${this._config.protocol}' protocol`,
      );
    }
    const isOptions = typeof optionsOrIncludeFields === "object";
    const includeFields = isOptions ? optionsOrIncludeFields.includeFields : optionsOrIncludeFields;
    const templateArgs = isOptions ? optionsOrIncludeFields.includeTemplateArgs : includeTemplateArgs;
    return client.getTypeInfo(typeName, includeFields, templateArgs);
  }

  /**
   * Get symbol information for the current context.
   * @param options - Thread/frame context and search options
   */
  async getSymbol(options?: SymbolQueryOptions): Promise<SymbolInfo>;
  /** @deprecated Use `getSymbol(options)` */
  async getSymbol(threadId?: string, frameIndex?: number, symbolName?: string, fuzzyMatch?: boolean): Promise<SymbolInfo>;
  async getSymbol(
    optionsOrThreadId?: SymbolQueryOptions | string,
    frameIndex?: number,
    symbolName?: string,
    fuzzyMatch?: boolean,
  ): Promise<SymbolInfo> {
    const client = this.requireExtendedClient();
    if (typeof client.getSymbol !== "function") {
      throw commandError(
        ErrorCodes.UnsupportedCommand,
        `Symbol information is not supported by the '${this._config.protocol}' protocol`,
      );
    }
    const isOptions = typeof optionsOrThreadId === "object";
    const threadId = isOptions ? optionsOrThreadId.threadId : optionsOrThreadId;
    const fi = isOptions ? optionsOrThreadId.frameIndex : frameIndex;
    const name = isOptions ? optionsOrThreadId.symbolName : symbolName;
    const fuzzy = isOptions ? optionsOrThreadId.fuzzyMatch : fuzzyMatch;
    const tid = await this.resolveThreadId(threadId);
    const resolvedFrame = fi ?? this.manager.getActiveFrameIndex();
    return client.getSymbol(tid, resolvedFrame, name, fuzzy);
  }

  /**
   * Get target metadata such as executable and module counts.
   */
  async getTargetMetadata(): Promise<TargetMetadata> {
    const client = this.requireExtendedClient();
    if (typeof client.getTargetMetadata !== "function") {
      throw commandError(
        ErrorCodes.UnsupportedCommand,
        `Target metadata is not supported by the '${this._config.protocol}' protocol`,
      );
    }
    return client.getTargetMetadata();
  }

  /**
   * Get batched thread information for a thread.
   * @param threadId - Thread ID (defaults to active thread)
   */
  async getThreadBatchInfo(threadId?: string): Promise<ThreadBatchInfo> {
    const client = this.requireExtendedClient();
    if (typeof client.getThreadBatchInfo !== "function") {
      throw commandError(
        ErrorCodes.UnsupportedCommand,
        `Thread batch information is not supported by the '${this._config.protocol}' protocol`,
      );
    }
    const tid = await this.resolveThreadId(threadId);
    return client.getThreadBatchInfo(tid);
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

  /**
   * Get the execution state of a thread.
   * @param threadId - Thread ID (defaults to active thread)
   */
  async threadState(threadId?: string): Promise<string> {
    const client = this.requireClient();
    const tid = await this.resolveThreadId(threadId);
    return client.threadState(tid);
  }

  /**
   * Set the value of an object field.
   * @param objectId - Object handle that owns the field
   * @param fieldId - Field identifier within the object
   * @param value - New value
   */
  async setField(objectId: string, fieldId: string, value: unknown): Promise<void> {
    const client = this.requireClient();
    await client.setField(objectId, fieldId, value);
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
    return this.ensurePerfClient();
  }

  /**
   * Lazily obtain the performance client.
    *
    * @deprecated Use the synchronous `dbg.perf` getter (same behavior).
    * Removed in the next major version.
    *
    * @example
    * ```ts
    * const perf = dbg.perf;
    * const report = await perf.checkup(await perf.resolve());
    * ```
    */
  async perfAsync(): Promise<PerfClient> {
    return this.ensurePerfClient();
  }

  private ensurePerfClient(): PerfClient {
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

  /**
   * List sessions. In daemon mode this queries the daemon; otherwise it lists
   * the in-process sessions.
   */
  async sessions(): Promise<SdkSessionInfo[]> {
    if (this._daemon !== null) {
      return (await this._daemon.request(DaemonCommands.sessions)) as SdkSessionInfo[];
    }
    const manager = this.manager as unknown as {
      listSessions?: () => SdkSessionInfo[];
    };
    return typeof manager.listSessions === "function" ? manager.listSessions() : [];
  }

  /**
   * Switch the active session.
   * @param sessionId - Session to make current
   */
  async switchSession(sessionId: string): Promise<this> {
    return this.runExclusive(() => this.doSwitchSession(sessionId));
  }

  private async doSwitchSession(sessionId: string): Promise<this> {
    if (this._daemon !== null) {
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
      this._events.stopPolling();
      this._events.startPolling(client);
      this._connected = true;
      this._state =
        meta.activeThreadId !== undefined && meta.activeThreadId.length > 0
          ? "paused"
          : "running";
      return this;
    }

    const manager = this.manager as unknown as {
      setCurrentSession?: (id: string) => boolean;
      getClient?: (id: string) => DebugProtocol | undefined;
    };
    if (typeof manager.setCurrentSession !== "function" || !manager.setCurrentSession(sessionId)) {
      throw commandError(ErrorCodes.ResourceNotFound, `Session '${sessionId}' not found`);
    }
    const client = manager.getClient?.(sessionId);
    if (client !== undefined) {
      this._events.stopPolling();
      this._events.startPolling(client);
    }
    // Infer the execution state the same way the daemon branch does: an
    // active thread is recorded by the session's most recent stop event.
    const session = this.manager.getSession(sessionId);
    const activeThread = session?.activeThreadId;
    this._state =
      activeThread !== undefined && activeThread.length > 0 ? "paused" : "running";
    return this;
  }

  /**
   * Restart the current session, reusing the original launch/attach options.
   * The current session (and any SDK-managed target) is stopped first.
   */
  async restart(): Promise<this> {
    return this.runExclusive(async () => {
      const launchOptions = this._launchOptions;
      const attachOptions = this._attachOptions;
      const daemonSocket = this._daemonSocketPath;
      const wasDaemon = this._daemon !== null || this._daemonSocketPath !== undefined;
      const config = { ...this._config };

      // Internal do* calls: restart already holds the lifecycle lock, so the
      // public connect/disconnect wrappers must not be re-entered here.
      await this.doDisconnect({ terminateTarget: true });

      if (wasDaemon) {
        await this.useDaemon(daemonSocket);
      }

      if (launchOptions !== undefined) {
        const nextConfig = normalizeLaunchConfig(launchOptions);
        this._config = nextConfig;
        if (!wasDaemon) {
          const target = await launchManagedTarget(nextConfig);
          this._target = target;
        }
        await this.doConnect();
        if (!wasDaemon) this.startTargetOutputPump();
        return this;
      }

      this._config =
        attachOptions !== undefined ? normalizeAttachConfig(attachOptions) : DebugConfigSchema.parse(config);
      await this.doConnect();
      return this;
    });
  }

  /**
   * Stop a session (current session by default).
   * @param sessionId - Session to stop
   */
  async stop(sessionId?: string): Promise<void> {
    const id = sessionId ?? this.manager.getCurrentSessionId();

    if (this._daemon !== null && id !== undefined) {
      await this._daemon.request(DaemonCommands.stop, {}, id).catch(() => {});
    }

    const manager = this.manager as unknown as {
      closeSession?: (id?: string) => Promise<void>;
      removeSession?: (id: string) => boolean;
    };
    if (id !== undefined && typeof manager.closeSession === "function") {
      await manager.closeSession(id).catch(() => {});
    } else if (id !== undefined && typeof manager.removeSession === "function") {
      manager.removeSession(id);
    }

    const remaining = this.manager.getCurrentSessionId();
    if (remaining === undefined) {
      this._connected = false;
      this._state = "disconnected";
      this._events.stopPolling();
    }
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
      {
        interval: options?.intervalMs ?? options?.interval ?? 200,
        timeout: options?.timeoutMs ?? options?.timeout ?? 30000,
      },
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
      throw commandError(
        ErrorCodes.UnsupportedCommand,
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
      {
        interval: options?.intervalMs ?? options?.interval ?? 500,
        timeout: options?.timeoutMs ?? options?.timeout ?? 30000,
      },
    );
  }

  /**
   * Cancel a watch by handle.
   * @deprecated Use `handle.cancel()` (same behavior). Removed in the next major version.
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

