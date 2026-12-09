/**
 * Daemon Server
 *
 * Long-running process that owns a SessionManager, polls protocol clients
 * for events into a per-session EventBuffer, and serves commands over IPC.
 *
 * The event poll loop is the single consumer of each client's
 * `waitForEvent`, so CLI/SDK consumers read events from the buffer
 * (via `events` / `await` / `waitForEvent` / `output` commands) without
 * competing with the daemon itself.
 */

import process from "node:process";
import crypto from "node:crypto";
import { SessionManager } from "../session/manager.js";
import { PACKAGE_VERSION } from "../version.js";
import { getRegisteredProtocols } from "../protocol/client.js";
import type { DebugConfig, DebugEvent } from "../types/index.js";
import { mapBreakpointLocationToRemote, sourceMapFromConfig } from "../types/config.js";
import type { DebugProtocol } from "../protocol/base.js";
import { isEventPushCapable } from "../protocol/base.js";
import type { ExtendedDebugProtocol } from "../protocol/extended.js";
import { hasFeature } from "../protocol/extended.js";
import { APIError, serializeAPIError } from "../protocol/errors.js";
import { createIpcServer, exceedsFrameLimit, resolveSocketPath } from "../ipc/index.js";
import type { IpcServerHandle, IpcConnection } from "../ipc/index.js";
import { EventBuffer, STOP_EVENT_TYPES } from "./eventBuffer.js";
import { createSessionBackend, OUTPUT_PROTOCOLS } from "./backend.js";
import type { EventSource, SessionBackend, SessionCapabilities, TargetController } from "./backend.js";
import { LaunchError, launchTarget } from "./launch.js";
import {
  DaemonCommands,
  INVOKE_METHODS,
  PROTOCOL_VERSION,
  serializeValue,
} from "./protocol.js";
import {
  IpcCommandError as CommandError,
  collectIpcStatus,
  hasActiveIpcWork,
  resolveIpcCommand,
  shutdownIpcExtensions,
} from "../ipc/commands.js";
import type { AwaitMode, IpcRequest, IpcResponse } from "./protocol.js";

// ─── Options ─────────────────────────────────────────────────────────────────

export interface DaemonServerOptions {
  /** Socket path (defaults to resolveSocketPath()) */
  socketPath?: string;
  /** Per-session event buffer capacity (default 1000) */
  eventBufferCapacity?: number;
  /** Event poll interval per session in milliseconds (default 200) */
  pollIntervalMs?: number;
  /** Stop the daemon after this many milliseconds without requests (0 disables) */
  idleTimeoutMs?: number;
  /** Require this token in the `hello` handshake */
  token?: string;
  /** Invoked after the server fully stops (used by the standalone entry) */
  onStopped?: () => void;
}

// ─── DaemonServer ────────────────────────────────────────────────────────────

export class DaemonServer {
  private manager: SessionManager;
  private backends = new Map<string, SessionBackend>();
  private buffers = new Map<string, EventBuffer>();
  private outputCursors = new Map<string, number>();
  /** Server-side await cursor per session (persists across client connections) */
  private awaitCursors = new Map<string, number>();
  /** Consume cursor for the `waitForEvent` command per session (fallback) */
  private eventCursors = new Map<string, number>();
  /** Per-connection consume cursor so clients do not steal each other's events */
  private connectionEventCursors = new WeakMap<IpcConnection, Map<string, number>>();
  /** Per-session await serialization chain */
  private awaitChains = new Map<string, Promise<void>>();
  /** Active await per session; aborted by the awaitCancel command */
  private activeAwaits = new Map<string, AbortController>();
  /** Whether the target is currently paused, per session (single source of truth) */
  private pausedStates = new Map<string, boolean>();
  /** Per-session serialization chain for logpoint auto-continue */
  private logpointChains = new Map<string, Promise<unknown>>();
  /** Per-connection serialization chain for consume-cursor updates */
  private cursorChains = new WeakMap<IpcConnection, Promise<unknown>>();
  /** Consecutive poll failures per session */
  private pollErrors = new Map<string, number>();
  /** Last poll error per session */
  private lastPollErrors = new Map<string, string>();
  private handle: IpcServerHandle | null = null;
  private running = false;
  /** Set while stop() drains sessions; new debug/attach requests are rejected */
  private stopping = false;
  /** In-flight request handlers awaited by stop() before tearing down connections */
  private inflight = new Set<Promise<void>>();
  private pollPromise: Promise<void> | null = null;
  private capacity: number;
  private pollIntervalMs: number;
  private idleTimeoutMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private _socketPath: string;
  private token: string | undefined;
  private startedAt = Date.now();
  private onStoppedCallback: (() => void) | undefined;
  /** Session explicitly bound to an IPC connection by `attach`/`debug` */
  private boundSessions = new WeakMap<IpcConnection, string>();
  /** Per-server state bag shared with external command domains */
  private domainState = new Map<string, unknown>();
  /** Sessions whose protocol client pushes events instead of being polled */
  private pushSessions = new Set<string>();
  /**
   * Session-method overrides that replace or wrap reflective invocation.
   * Registered once at construction; the invoke command dispatches through
   * this table before falling back to reflection, so special routing stays
   * declarative instead of growing an if-chain in the request handler.
   */
  private invokeOverrides = new Map<
    string,
    (client: DebugProtocol, sid: string, args: unknown[]) => Promise<unknown>
  >([
    [
      "enableBreakpoint",
      (_client, sid, args) =>
        this.manager
          .enableBreakpoint(String(args[0] ?? ""), sid)
          .then(() => null),
    ],
    [
      "disableBreakpoint",
      (_client, sid, args) =>
        this.manager
          .disableBreakpoint(String(args[0] ?? ""), sid)
          .then(() => null),
    ],
    [
      "resume",
      async (client, sid, args) => {
        const resume = (client as unknown as Record<string, unknown>)[
          "resume"
        ] as (...a: unknown[]) => Promise<unknown>;
        const result = await resume.apply(client, args);
        // Track the paused state so logpoint auto-continue can be folded
        // across consumers: a successful resume means the target runs again.
        this.pausedStates.set(sid, false);
        return result;
      },
    ],
  ]);

  constructor(options: DaemonServerOptions = {}, manager?: SessionManager) {
    this.manager = manager ?? new SessionManager();
    this.capacity = options.eventBufferCapacity ?? 1000;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 0;
    this._socketPath = resolveSocketPath(options.socketPath);
    this.token = options.token;
    this.onStoppedCallback = options.onStopped;
  }

  /** The resolved socket endpoint path */
  get socketPath(): string {
    return this._socketPath;
  }

  /**
   * Start the daemon: open the IPC listener and begin event polling.
   */
  async start(): Promise<{ socketPath: string }> {
    if (this.running) {
      return { socketPath: this.socketPath };
    }
    this.running = true;
    this.handle = await createIpcServer(this.socketPath, (conn) => {
      conn.onData((msg) => {
        void this.handleConnectionMessage(conn, msg);
      });
    });
    this.pollPromise = this.pollLoop();
    this.resetIdleTimer();
    return { socketPath: this.socketPath };
  }

  /**
   * Stop the daemon: close all sessions, stop polling, close the listener.
   */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.stopping = true;
    await this.drainInflight();
    this.running = false;
    await shutdownIpcExtensions(this.domainState);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const ids = new Set<string>([
      ...this.backends.keys(),
      ...this.manager.getActiveSessions().map(({ id }) => id),
    ]);
    await Promise.all(Array.from(ids).map((id) => this.closeSession(id)));
    this.manager.clearSessions();
    this.backends.clear();
    this.buffers.clear();
    this.outputCursors.clear();
    this.awaitCursors.clear();
    this.eventCursors.clear();
    this.awaitChains.clear();
    this.pausedStates.clear();
    this.logpointChains.clear();
    for (const controller of this.activeAwaits.values()) {
      controller.abort();
    }
    this.activeAwaits.clear();
    this.pollErrors.clear();
    this.lastPollErrors.clear();
    if (this.pollPromise) {
      await this.pollPromise;
      this.pollPromise = null;
    }
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
    this.onStoppedCallback?.();
  }

  /** Wait for dispatched requests to finish so stop() answers instead of dropping them */
  private async drainInflight(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const deadline = Date.now() + 1000;
    for (;;) {
      if (this.inflight.size === 0) return;
      if (Date.now() >= deadline) return;
      try {
        await Promise.race(Array.from(this.inflight));
      } catch {
        // Handler errors are already encoded into responses
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  // ─── Session lifecycle ───

  private async closeSession(id: string): Promise<void> {
    const backend = this.backends.get(id);
    const client = this.manager.getSession(id)?.client;
    try {
      if (backend) {
        await backend.close();
      } else {
        await this.manager.closeSession(id);
      }
    } catch {
      // Session teardown is best-effort
    }
    this.manager.removeSession(id);
    this.backends.delete(id);
    this.buffers.delete(id);
    this.outputCursors.delete(id);
    this.awaitCursors.delete(id);
    this.eventCursors.delete(id);
    this.awaitChains.delete(id);
    this.pausedStates.delete(id);
    this.logpointChains.delete(id);
    // Detach the push handler before the client is dropped so a re-created
    // session with the same client never double-delivers into a dead buffer.
    if (this.pushSessions.delete(id) && client && isEventPushCapable(client)) {
      client.setEventHandler(null);
    }
    const activeAwait = this.activeAwaits.get(id);
    if (activeAwait !== undefined) {
      activeAwait.abort();
      this.activeAwaits.delete(id);
    }
    this.pollErrors.delete(id);
    this.lastPollErrors.delete(id);
  }

  // ─── Event Polling ───

  /**
   * Forward captured target process output into the session event buffer as
   * `output` events. Runs before the connection check so output produced
   * around a disconnect is still buffered.
   */
  private drainTargetOutput(id: string, backend: SessionBackend | undefined): void {
    const target = backend?.target;
    if (!target || typeof target.drainOutput !== "function") return;
    const lines = target.drainOutput();
    if (lines.length === 0) return;
    const buffer = this.getBuffer(id);
    for (const { text } of lines) {
      buffer.push({
        type: "output",
        threadId: "",
        location: "",
        timestamp: new Date(),
        data: [text],
      });
    }
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.idleTimeoutMs > 0) {
      // Active sessions must survive idle periods: the timer only fires when
      // there are neither sessions nor requests. Closing the last session or
      // finishing a request re-evaluates the timer via resetIdleTimer.
      if (this.manager.getActiveSessions().length > 0) return;
      if (hasActiveIpcWork(this.domainState)) return;
      this.idleTimer = setTimeout(() => {
        void this.stop();
      }, this.idleTimeoutMs);
    }
  }

  private getBuffer(sessionId: string): EventBuffer {
    let buffer = this.buffers.get(sessionId);
    if (!buffer) {
      buffer = new EventBuffer(this.capacity);
      this.buffers.set(sessionId, buffer);
    }
    return buffer;
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      const sessions = this.manager.getActiveSessions();
      if (sessions.length === 0) {
        // Idle backoff: no shorter than the poll interval so a freshly
        // created session is noticed within one polling period.
        await sleep(Math.min(EMPTY_POLL_INTERVAL_MS, this.pollIntervalMs));
        continue;
      }
      await Promise.all(sessions.map(({ id, client }) => this.pollSession(id, client)));
    }
  }

  private async pollSession(id: string, client: DebugProtocol): Promise<void> {
    if (!this.running) return;
    const backend = this.backends.get(id);
    this.drainTargetOutput(id, backend);
    const source: EventSource = backend?.eventSource ?? (client as EventSource);
    if (this.pushSessions.has(id)) {
      // Events are delivered straight into the buffer by the push handler
      // (enableEventPush); keep the poll cadence only for target-output
      // draining so the shared poll loop does not spin.
      await sleep(this.pollIntervalMs);
      return;
    }
    if (!source.isConnected()) {
      // A disconnected session must not spin the poll loop. Yield to the
      // event loop so IPC commands and timers remain responsive.
      await sleep(this.pollIntervalMs);
      return;
    }
    try {
      const drain = source.drainEvents;
      const drained = typeof drain === "function" ? drain.call(source) : [];
      if (drained.length > 0) {
        for (const event of drained) this.pushEvent(id, event);
        this.pollErrors.set(id, 0);
        this.lastPollErrors.delete(id);
        return;
      }
      const event = await source.waitForEvent(this.pollIntervalMs);
      if (event && this.running) {
        this.pushEvent(id, event as DebugEvent);
        if (typeof drain === "function") {
          const more = drain.call(source);
          for (const extra of more) this.pushEvent(id, extra);
        }
      }
      this.pollErrors.set(id, 0);
      this.lastPollErrors.delete(id);
    } catch (err) {
      // Back off so a protocol that rejects immediately cannot starve the
      // daemon's event loop (and therefore all IPC handling).
      this.pollErrors.set(id, (this.pollErrors.get(id) ?? 0) + 1);
      this.lastPollErrors.set(id, err instanceof Error ? err.message : String(err));
      await sleep(this.pollIntervalMs);
    }
  }

  // ─── Request Handling ───

  private async handleConnectionMessage(conn: IpcConnection, msg: unknown): Promise<void> {
    const req = msg as IpcRequest;
    if (!req || typeof req.id !== "number" || typeof req.command !== "string") {
      return;
    }
    const task = this.handleConnectionRequest(conn, req).finally(() => {
      this.inflight.delete(task);
    });
    this.inflight.add(task);
    await task;
  }

  private async handleConnectionRequest(conn: IpcConnection, req: IpcRequest): Promise<void> {
    const response = await this.handleRequest(req, conn);
    if (exceedsFrameLimit(response)) {
      try {
        conn.send({
          id: req.id,
          ok: false,
          error: {
            code: "response_too_large",
            message: `IPC response exceeds maximum size`,
          },
          seq: response.seq,
        });
      } catch {
        // Connection may have closed mid-request
      }
      return;
    }
    try {
      conn.send(response);
    } catch (err) {
      // The response could not be encoded (for example an oversized result).
      // Fall back to a small structured error so the client does not wait
      // for the request timeout.
      try {
        conn.send({
          id: req.id,
          ok: false,
          error: {
            code: "response_too_large",
            message: err instanceof Error ? err.message : String(err),
          },
          seq: response.seq,
        });
      } catch {
        // Connection may have closed mid-request
      }
    }
  }

  private async handleRequest(req: IpcRequest, conn?: IpcConnection): Promise<IpcResponse> {
    this.resetIdleTimer();
    const sid = this.resolveSessionId(req, conn);
    let response: IpcResponse;
    try {
      const result = await this.dispatch(req, conn);
      response = {
        id: req.id,
        ok: true,
        result,
        seq: this.latestSeq(sid),
      };
    } catch (err) {
      const code = err instanceof CommandError ? err.code : "internal_error";
      const message = err instanceof Error ? err.message : String(err);
      const error: NonNullable<IpcResponse["error"]> = { code, message };
      // Preserve the protocol layer's structured error so clients can
      // distinguish input/connection/protocol failures across the IPC
      // boundary instead of seeing a generic internal_error.
      if (err instanceof APIError) {
        Object.assign(error, serializeAPIError(err));
      }
      response = { id: req.id, ok: false, error, seq: this.latestSeq(sid) };
    }
    this.resetIdleTimer();
    return response;
  }

  private latestSeq(sessionId?: string): number {
    const sid = sessionId ?? this.manager.getCurrentSessionId();
    return sid ? this.buffers.get(sid)?.latest()?.seq ?? 0 : 0;
  }

  private getCapabilities(
    sessionId: string,
    protocol: string,
  ): SessionCapabilities {
    return (
      this.backends.get(sessionId)?.capabilities ?? {
        output: OUTPUT_PROTOCOLS.has(protocol),
        launch: false,
        hitCount: false,
        drainEvents: false,
        eventMode: "poll",
      }
    );
  }

  private tokensMatch(expected: string, provided: string): boolean {
    const expectedBuffer = Buffer.from(expected);
    const providedBuffer = Buffer.from(provided);
    if (expectedBuffer.length !== providedBuffer.length) return false;
    return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
  }

  private resolveSessionId(req: IpcRequest, conn?: IpcConnection): string | undefined {
    const params = (req.params ?? {}) as { sessionId?: unknown };
    const fromParams = typeof params.sessionId === "string" ? params.sessionId : undefined;
    const bound = conn ? this.boundSessions.get(conn) : undefined;
    return req.sessionId ?? fromParams ?? bound ?? this.manager.getCurrentSessionId();
  }

  private requireSession(
    req: IpcRequest,
    conn?: IpcConnection,
  ): { id: string; client: NonNullable<ReturnType<SessionManager["getClient"]>> } {
    const sid = this.resolveSessionId(req, conn);
    if (!sid) {
      throw new CommandError("no_session", "No active session");
    }
    const client = this.manager.getClient(sid);
    if (!client) {
      throw new CommandError("session_not_found", `Session '${sid}' not found`);
    }
    return { id: sid, client };
  }

  private getEventCursor(sessionId: string, conn?: IpcConnection): number {
    if (!conn) return this.eventCursors.get(sessionId) ?? 0;
    return this.connectionEventCursors.get(conn)?.get(sessionId) ?? 0;
  }

  private setEventCursor(sessionId: string, seq: number, conn?: IpcConnection): void {
    if (!conn) {
      this.eventCursors.set(
        sessionId,
        Math.max(this.eventCursors.get(sessionId) ?? 0, seq),
      );
      return;
    }
    let cursors = this.connectionEventCursors.get(conn);
    if (!cursors) {
      cursors = new Map<string, number>();
      this.connectionEventCursors.set(conn, cursors);
    }
    cursors.set(sessionId, Math.max(cursors.get(sessionId) ?? 0, seq));
  }

  private async withAwaitLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.awaitChains.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.awaitChains.set(sessionId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.awaitChains.get(sessionId) === tail) {
        this.awaitChains.delete(sessionId);
      }
    }
  }

  /**
   * Append an event to the session buffer and track the target's paused
   * state, which the logpointContinue command relies on as its single
   * source of truth for whether a resume must be issued.
   */
  private pushEvent(sessionId: string, event: DebugEvent): void {
    this.getBuffer(sessionId).push(event);
    if (STOP_EVENT_TYPES.includes(event.type)) {
      this.pausedStates.set(sessionId, true);
    }
  }

  /**
   * Register the session's protocol client as an event-push consumer when
   * it supports it (EventPushCapable). Push-fed sessions no longer need the
   * per-session `waitForEvent` poll: decoded events land in the buffer
   * immediately, and `pollSession` only keeps draining target output.
   */
  private enableEventPush(sessionId: string): void {
    const backend = this.backends.get(sessionId);
    const client = this.manager.getClient(sessionId);
    if (!client) return;
    const source: EventSource = backend?.eventSource ?? (client as EventSource);
    if (!isEventPushCapable(source)) return;
    source.setEventHandler((event) => {
      try {
        this.pushEvent(sessionId, event as DebugEvent);
      } catch {
        // Buffer overflow handling must not break the protocol reader loop
      }
    });
    this.pushSessions.add(sessionId);
  }

  /** Serialize logpoint auto-continue per session (independent of the await lock) */
  private async withLogpointLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.logpointChains.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.logpointChains.set(sessionId, tail);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.logpointChains.get(sessionId) === tail) {
        this.logpointChains.delete(sessionId);
      }
    }
  }

  /**
   * Serialize consume-cursor updates (read → fetch → write) per connection so
   * concurrent waitForEvent/output requests on one connection cannot observe
   * the same cursor and hand out the same events twice.
   */
  private async withCursorLock<T>(conn: IpcConnection, fn: () => Promise<T>): Promise<T> {
    const previous = this.cursorChains.get(conn) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.cursorChains.set(conn, tail);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async dispatch(
    req: IpcRequest,
    conn?: IpcConnection,
  ): Promise<unknown> {
    const params = req.params ?? {};

    switch (req.command) {
      case DaemonCommands.hello: {
        const version = Number(params["protocolVersion"]);
        if (version !== PROTOCOL_VERSION) {
          throw new CommandError(
            "protocol_mismatch",
            `Daemon protocol version ${PROTOCOL_VERSION} does not match client version ${version || "unknown"}. Restart the daemon.`,
          );
        }
        if (this.token) {
          const provided = typeof params["token"] === "string" ? params["token"] : "";
          if (!this.tokensMatch(this.token, provided)) {
            throw new CommandError(
              "unauthorized",
              "Daemon authentication required. Start the daemon again or check the token file.",
            );
          }
        }
        return {
          protocolVersion: PROTOCOL_VERSION,
          packageVersion: PACKAGE_VERSION,
          protocols: getRegisteredProtocols(),
        };
      }

      case DaemonCommands.ping:
        return {
          pong: true,
          pid: process.pid,
          uptimeMs: Date.now() - this.startedAt,
          socketPath: this.socketPath,
        };

      case DaemonCommands.status:
        return {
          socketPath: this.socketPath,
          pid: process.pid,
          uptimeMs: Date.now() - this.startedAt,
          protocolVersion: PROTOCOL_VERSION,
          packageVersion: PACKAGE_VERSION,
          protocols: getRegisteredProtocols(),
          currentSessionId: this.manager.getCurrentSessionId(),
          idleTimeoutMs: this.idleTimeoutMs,
          sessions: serializeValue(this.manager.listSessions()),
          bufferedEvents: Object.fromEntries(
            Array.from(this.buffers.entries()).map(([id, b]) => [id, b.size()]),
          ),
          droppedEvents: Array.from(this.buffers.values()).reduce(
            (sum, b) => sum + b.dropped,
            0,
          ),
          pollErrors: Object.fromEntries(this.pollErrors),
          lastPollErrors: Object.fromEntries(this.lastPollErrors),
          sessionCapabilities: Object.fromEntries(
            Array.from(this.backends.entries()).map(([id, backend]) => [
              id,
              backend.capabilities,
            ]),
          ),
          ...collectIpcStatus(this.domainState),
        };

      case DaemonCommands.sessions:
        return serializeValue(this.manager.listSessions());

      case DaemonCommands.debug: {
        if (this.stopping) {
          throw new CommandError("shutting_down", "Daemon is shutting down; no new sessions");
        }
        const config = params["config"] as DebugConfig | undefined;
        if (!config) {
          throw new CommandError("invalid_params", "debug requires a config parameter");
        }
        let target: TargetController | null;
        try {
          target = await launchTarget(config);
        } catch (err) {
          const code = err instanceof LaunchError ? err.code : "launch_failed";
          throw new CommandError(
            code,
            err instanceof Error ? err.message : String(err),
          );
        }
        let sessionId: string;
        try {
          sessionId = await this.manager.createSession(config);
        } catch (err) {
          await target?.stop();
          throw err;
        }
        const client = this.manager.getClient(sessionId);
        if (!client) {
          await target?.stop();
          throw new CommandError("session_failed", "Failed to create debug session");
        }
        this.backends.set(
          sessionId,
          createSessionBackend(sessionId, config, client, target ?? undefined),
        );
        this.buffers.set(sessionId, new EventBuffer(this.capacity));
        this.outputCursors.set(sessionId, 0);
        this.enableEventPush(sessionId);
        if (conn) this.boundSessions.set(conn, sessionId);
        return {
          sessionId,
          protocol: client.protocolName(),
          languages: client.supportedLanguages(),
          connected: client.isConnected(),
          capabilities: this.backends.get(sessionId)?.capabilities,
        };
      }

      case DaemonCommands.attach: {
        if (this.stopping) {
          throw new CommandError("shutting_down", "Daemon is shutting down; no new sessions");
        }
        const sid = this.resolveSessionId(req, conn);
        if (!sid) {
          throw new CommandError("no_session", "No active session on the daemon");
        }
        const session = this.manager.getSession(sid);
        if (!session) {
          throw new CommandError("session_not_found", `Session '${sid}' not found`);
        }
        this.manager.setCurrentSession(sid);
        if (conn) this.boundSessions.set(conn, sid);
        const client = session.client;
        return {
          sessionId: sid,
          protocol: client.protocolName(),
          languages: client.supportedLanguages(),
          connected: client.isConnected(),
          host: session.config.host,
          port: session.config.port,
          config: session.config,
          activeThreadId: session.activeThreadId,
          activeFrameIndex: session.activeFrameIndex,
          capabilities: this.getCapabilities(sid, client.protocolName()),
        };
      }

      case DaemonCommands.state: {
        const sid = this.resolveSessionId(req, conn);
        const session = this.manager.getSession(sid ?? "");
        if (!session || !sid) {
          throw new CommandError(
            "no_session",
            sid ? `Session '${sid}' not found` : "No active session",
          );
        }
        if (typeof params["activeThreadId"] === "string") {
          session.activeThreadId = params["activeThreadId"];
        }
        if (typeof params["activeFrameIndex"] === "number") {
          session.activeFrameIndex = params["activeFrameIndex"];
        }
        return {
          sessionId: sid,
          activeThreadId: session.activeThreadId,
          activeFrameIndex: session.activeFrameIndex,
        };
      }

      case DaemonCommands.seq: {
        const sid = this.resolveSessionId(req, conn);
        return { sessionId: sid, seq: this.latestSeq(sid) };
      }

      case DaemonCommands.stop: {
        const sid = this.resolveSessionId(req, conn);
        if (!sid) {
          throw new CommandError("no_session", "No active session to stop");
        }
        if (!this.manager.getSession(sid)) {
          throw new CommandError("session_not_found", `Session '${sid}' not found`);
        }
        await this.closeSession(sid);
        if (conn) this.boundSessions.delete(conn);
        return { stopped: sid };
      }

      case DaemonCommands.invoke: {
        const { id: sid, client } = this.requireSession(req, conn);
        const method = params["method"] as string | undefined;
        const args = (params["args"] as unknown[] | undefined) ?? [];
        const spec = method === undefined ? undefined : INVOKE_METHODS.find((m) => m.method === method);
        if (!method || !spec) {
          throw new CommandError("method_not_allowed", `Method '${method ?? ""}' is not allowed for remote invocation`);
        }
        // Declarative capability gate: extended methods are rejected before
        // reaching the protocol client when the session lacks the feature.
        if (
          spec.requiresFeature !== undefined &&
          !hasFeature(client as ExtendedDebugProtocol, spec.requiresFeature)
        ) {
          throw new CommandError("unsupported_operation", `Method '${method}' is not supported by this session`);
        }
        // Overrides first: enable/disable breakpoints go through the
        // daemon-side SessionManager so the simulated fallback
        // (remove+cache / re-set) persists across CLI runs; resume updates
        // the paused-state bookkeeping used by logpoint auto-continue.
        const override = this.invokeOverrides.get(method);
        if (override) {
          return serializeValue(await override(client, sid, args));
        }
        if (method === "setBreakpoint" && args.length > 0 && typeof args[0] === "string") {
          const stored = this.manager.getSession(sid)?.config as Record<string, unknown> | undefined;
          const mapped = mapBreakpointLocationToRemote(args[0], stored ? sourceMapFromConfig(stored) : undefined);
          args[0] = mapped;
        }
        const fn = (client as unknown as Record<string, unknown>)[method];
        if (typeof fn !== "function") {
          throw new CommandError("unsupported_operation", `Method '${method}' is not supported by this session`);
        }
        return serializeValue(await (fn as (...a: unknown[]) => unknown).apply(client, args));
      }

      case DaemonCommands.waitForEvent: {
        const sid = this.requireSession(req, conn).id;
        const timeoutMs = Number(params["timeoutMs"] ?? 0) || 0;
        // Cursor read/fetch/write is atomic per connection so concurrent
        // requests cannot observe the same cursor and duplicate events.
        const fetchEvent = async (): Promise<DebugEvent | null> => {
          const buffer = this.getBuffer(sid);
          const cursor = this.getEventCursor(sid, conn);
          const pending = buffer.since(cursor)[0];
          if (pending) {
            this.setEventCursor(sid, pending.seq, conn);
            return pending.event;
          }
          if (timeoutMs <= 0) return null;
          const buffered = await buffer.waitForAny(timeoutMs);
          if (buffered) {
            this.setEventCursor(sid, buffered.seq, conn);
          }
          return buffered?.event ?? null;
        };
        return serializeValue(conn ? await this.withCursorLock(conn, fetchEvent) : await fetchEvent());
      }

      case DaemonCommands.await: {
        const sid = this.requireSession(req, conn).id;
        const rawTimeout = params["timeoutMs"];
        const parsedTimeout =
          rawTimeout === undefined || rawTimeout === null ? 30000 : Number(rawTimeout);
        const timeoutMs =
          Number.isFinite(parsedTimeout) && parsedTimeout >= 0 ? parsedTimeout : 30000;
        const mode: AwaitMode =
          params["mode"] === "new" || params["mode"] === "all"
            ? params["mode"]
            : "since";
        const hasExplicitSeq =
          params["afterSeq"] !== undefined && params["afterSeq"] !== null;
        const deadline = Date.now() + timeoutMs;
        const buffered = await this.withAwaitLock(sid, async () => {
          const buffer = this.getBuffer(sid);
          let afterSeq: number;
          if (hasExplicitSeq) {
            afterSeq = Number(params["afterSeq"]) || 0;
          } else if (mode === "new") {
            afterSeq = buffer.latest()?.seq ?? 0;
          } else if (mode === "all") {
            // "all" consumes unconsumed stops in order (cursor semantics).
            // When this session has never awaited before, fall back to the
            // most recent buffered stop so a fresh consumer still learns
            // where the target stopped.
            const cursor = this.awaitCursors.get(sid) ?? 0;
            const neverAwaited = !this.awaitCursors.has(sid);
            const unconsumedStop = buffer
              .since(cursor)
              .find((e) => STOP_EVENT_TYPES.includes(e.event.type));
            const lastStop = buffer
              .since(0)
              .filter((e) => STOP_EVENT_TYPES.includes(e.event.type))
              .pop();
            afterSeq =
              unconsumedStop !== undefined
                ? cursor
                : neverAwaited && lastStop !== undefined
                  ? lastStop.seq - 1
                  : cursor;
          } else {
            afterSeq = this.awaitCursors.get(sid) ?? 0;
          }
          const remaining = Math.max(0, deadline - Date.now());
          const controller = new AbortController();
          this.activeAwaits.set(sid, controller);
          try {
            const hit = await buffer.waitForStop(afterSeq, remaining, controller.signal);
            if (hit && !hasExplicitSeq) {
              this.awaitCursors.set(
                sid,
                Math.max(this.awaitCursors.get(sid) ?? 0, hit.seq),
              );
            }
            return hit;
          } finally {
            if (this.activeAwaits.get(sid) === controller) {
              this.activeAwaits.delete(sid);
            }
          }
        });
        return serializeValue(buffered);
      }

      case DaemonCommands.awaitCancel: {
        const sid = this.requireSession(req, conn).id;
        const controller = this.activeAwaits.get(sid);
        if (controller !== undefined) {
          controller.abort();
          return { cancelled: true };
        }
        return { cancelled: false };
      }

      case DaemonCommands.logpointContinue: {
        const sid = this.requireSession(req, conn).id;
        const threadId = typeof params["threadId"] === "string" ? params["threadId"] : undefined;
        const continued = await this.withLogpointLock(sid, async () => {
          // Single source of truth for the target's paused state: only the
          // first consumer after a stop issues the resume, later ones are
          // folded so concurrent logpoint hits cannot double-continue.
          if (this.pausedStates.get(sid) !== true) return false;
          const client = this.manager.getClient(sid);
          if (!client) return false;
          await client.resume(threadId);
          this.pausedStates.set(sid, false);
          return true;
        });
        return { continued };
      }

      case DaemonCommands.events: {
        const sid = this.requireSession(req, conn).id;
        const since = Number(params["since"] ?? 0) || 0;
        return serializeValue(this.getBuffer(sid).since(since));
      }

      case DaemonCommands.output: {
        const { id: sid, client } = this.requireSession(req, conn);
        const protocol = client.protocolName();
        const supported =
          this.backends.get(sid)?.capabilities.output ??
          OUTPUT_PROTOCOLS.has(protocol);
        const drain = async (): Promise<{ lines: string[]; dropped: number }> => {
          const buffer = this.getBuffer(sid);
          const cursor = this.outputCursors.get(sid) ?? 0;
          const lines: string[] = [];
          let newCursor = cursor;
          for (const buffered of buffer.since(cursor)) {
            if (buffered.event.type === "output" && buffered.event.data != null) {
              for (const line of extractOutputLines(buffered.event.data)) {
                lines.push(line);
              }
            }
            newCursor = Math.max(newCursor, buffered.seq);
          }
          this.outputCursors.set(sid, newCursor);
          return { lines, dropped: buffer.dropped };
        };
        const drained = conn ? await this.withCursorLock(conn, drain) : await drain();
        return { lines: drained.lines, supported, protocol, dropped: drained.dropped };
      }

      case DaemonCommands.shutdown: {
        setTimeout(() => {
          void this.stop();
        }, 10);
        return { shuttingDown: true };
      }

      default: {
        const handler = resolveIpcCommand(req.command);
        if (handler !== undefined) {
          const context = {
            ...(req.sessionId === undefined ? {} : { sessionId: req.sessionId }),
            state: this.domainState,
            requireSession: () => this.requireSession(req, conn),
          };
          return serializeValue(await handler(context, params));
        }
        throw new CommandError("unknown_command", `Unknown command '${req.command}'`);
      }
    }
  }
}

function extractOutputLines(data: unknown): string[] {
  if (typeof data === "string") return [data];
  if (Array.isArray(data)) return data.map((item) => String(item));
  if (typeof data === "object" && data !== null) {
    const nested = (data as { data?: unknown }).data;
    if (typeof nested === "string") return [nested];
    if (Array.isArray(nested)) return nested.map((item) => String(item));
  }
  return [String(data)];
}

/** Poll interval while the daemon has no sessions (keeps the loop cheap) */
const EMPTY_POLL_INTERVAL_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
