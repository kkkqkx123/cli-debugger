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
import { getRegisteredProtocols } from "../protocol/client.js";
import type { DebugConfig, DebugEvent } from "../types/index.js";
import type { DebugProtocol } from "../protocol/base.js";
import { createIpcServer, resolveSocketPath } from "../ipc/index.js";
import type { IpcServerHandle, IpcConnection } from "../ipc/index.js";
import { EventBuffer } from "./eventBuffer.js";
import { createSessionBackend, OUTPUT_PROTOCOLS } from "./backend.js";
import type { EventSource, SessionBackend, SessionCapabilities, TargetController } from "./backend.js";
import { LaunchError, launchTarget } from "./launch.js";
import {
  DaemonCommands,
  INVOKE_WHITELIST,
  PROTOCOL_VERSION,
  serializeValue,
} from "./protocol.js";
import { getPerfTool } from "../perf/index.js";
import { TargetResolver } from "../perf/target.js";
import { assertValidWatchAlerts, normalizeWatchSignals, runWatch } from "../perf/watch.js";
import type { ToolRequest } from "../perf/interface.js";
import type { Degradation, PerfTarget, PerfTargetHint } from "../perf/types.js";
import type { TimelinePoint } from "../perf/diagnostics/diagnose.js";
import type { WatchAlert } from "../perf/watch.js";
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

/** Error thrown when a command cannot be executed */
class CommandError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Server-side continuous sampling state */
interface PerfWatchSession {
  id: string;
  target: PerfTarget;
  signals: string[];
  intervalMs: number;
  durationMs: number;
  maxPoints: number;
  alerts: string[];
  points: TimelinePoint[];
  alertsFired: WatchAlert[];
  degradations: Degradation[];
  done: boolean;
  cancelled: boolean;
  reason: string;
  startedAt: number;
  lastAccessAt: number;
  doneAt?: number;
  abort: AbortController;
  task: Promise<void>;
}

/** Upper bound for concurrent watch sessions so polling cannot grow memory */
const MAX_WATCH_SESSIONS = 64;

/** Completed watch sessions older than this are evicted on next access */
const WATCH_DONE_TTL_MS = 60_000;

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
  /** Consecutive poll failures per session */
  private pollErrors = new Map<string, number>();
  /** Last poll error per session */
  private lastPollErrors = new Map<string, string>();
  private handle: IpcServerHandle | null = null;
  private running = false;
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
  /** Continuous perf sampling sessions keyed by watch id */
  private watchSessions = new Map<string, PerfWatchSession>();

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
    this.running = false;
    for (const session of this.watchSessions.values()) {
      try {
        session.abort.abort();
      } catch {
        // Best effort watch teardown
      }
    }
    for (const session of this.watchSessions.values()) {
      try {
        await session.task;
      } catch {
        // Watch tasks never reject; guard anyway
      }
    }
    this.watchSessions.clear();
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

  // ─── Session lifecycle ───

  private async closeSession(id: string): Promise<void> {
    const backend = this.backends.get(id);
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
      for (const session of this.watchSessions.values()) {
        if (!session.done) return;
      }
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
        const buffer = this.getBuffer(id);
        for (const event of drained) buffer.push(event);
        this.pollErrors.set(id, 0);
        this.lastPollErrors.delete(id);
        return;
      }
      const event = await source.waitForEvent(this.pollIntervalMs);
      if (event && this.running) {
        this.getBuffer(id).push(event as DebugEvent);
        if (typeof drain === "function") {
          const more = drain.call(source);
          if (more.length > 0) {
            const buffer = this.getBuffer(id);
            for (const extra of more) buffer.push(extra);
          }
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
    const response = await this.handleRequest(req, conn);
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
      response = { id: req.id, ok: false, error: { code, message }, seq: this.latestSeq(sid) };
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

  /**
   * Read a profiling artifact for perfArtifact requests.
   * Only known artifact extensions are served, bounded by maxBytes.
   */
  private async readPerfArtifact(
    remotePath: string,
    maxBytes: number,
  ): Promise<{ path: string; bytes: number; base64: string }> {
    if (remotePath.trim() === "") {
      throw new CommandError("invalid_input", "Artifact path cannot be empty");
    }
    const { default: fs } = await import("node:fs/promises");
    const { default: path } = await import("node:path");
    const resolved = path.resolve(remotePath);
    const ext = path.extname(resolved).toLowerCase();
    const allowedExts = [".hprof", ".jfr", ".pprof", ".data", ".collapsed", ".folded", ".json", ".trace", ".heapsnapshot", ".cpuprofile"];
    const basename = path.basename(resolved).toLowerCase();
    const known =
      allowedExts.includes(ext) ||
      basename.includes("perf.data") ||
      basename.includes("massif") ||
      basename.includes("callgrind") ||
      basename.includes("cachegrind") ||
      basename.includes("heaptrack");
    if (!known) {
      throw new CommandError(
        "forbidden",
        `Artifact type is not served: ${remotePath}`,
      );
    }
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      throw new CommandError("not_found", `Artifact not found: ${remotePath}`);
    }
    if (stat.size > maxBytes) {
      throw new CommandError(
        "too_large",
        `Artifact is ${stat.size} bytes, above the ${maxBytes} byte limit`,
      );
    }
    const content = await fs.readFile(resolved);
    const slice = content.subarray(0, maxBytes);
    return {
      path: resolved,
      bytes: slice.byteLength,
      base64: Buffer.from(slice).toString("base64"),
    };
  }

  private sweepExpiredWatches(exceptId?: string): void {
    const now = Date.now();
    for (const [id, session] of this.watchSessions) {
      if (id === exceptId || !session.done) {
        continue;
      }
      const doneAt = session.doneAt ?? session.startedAt;
      if (now - doneAt > WATCH_DONE_TTL_MS) {
        this.watchSessions.delete(id);
      }
    }
  }

  private parseWatchTarget(raw: unknown): { pid?: number; port?: number; name?: string; runtime?: string; remote?: boolean; sessionId?: string } | undefined {
    if (typeof raw !== "object" || raw === null) {
      return undefined;
    }
    const candidate = raw as { pid?: unknown; port?: unknown; name?: unknown; runtime?: unknown; remote?: unknown; sessionId?: unknown };
    const runtime = typeof candidate.runtime === "string" ? candidate.runtime : undefined;
    const remote = typeof candidate.remote === "boolean" ? candidate.remote : undefined;
    const sessionId = typeof candidate.sessionId === "string" ? candidate.sessionId : undefined;
    if (typeof candidate.pid === "number" && Number.isInteger(candidate.pid)) {
      return { pid: candidate.pid, ...(runtime === undefined ? {} : { runtime }), ...(remote === undefined ? {} : { remote }), ...(sessionId === undefined ? {} : { sessionId }) };
    }
    if (typeof candidate.port === "number" && Number.isInteger(candidate.port)) {
      return { port: candidate.port, ...(runtime === undefined ? {} : { runtime }), ...(sessionId === undefined ? {} : { sessionId }) };
    }
    if (typeof candidate.name === "string" && candidate.name.trim() !== "") {
      return { name: candidate.name, ...(runtime === undefined ? {} : { runtime }), ...(sessionId === undefined ? {} : { sessionId }) };
    }
    return undefined;
  }

  private async resolveWatchTarget(
    params: Record<string, unknown>,
    req: IpcRequest,
    conn?: IpcConnection,
  ): Promise<PerfTarget> {
    const direct = this.parseWatchTarget(params["target"]);
    if (direct !== undefined) {
      const resolver = new TargetResolver();
      const runtime = direct.runtime as PerfTarget["runtime"] | undefined;
      const extras = { ...(runtime === undefined ? {} : { runtime }), ...(direct.sessionId === undefined ? {} : { sessionId: direct.sessionId }) };
      try {
        if (direct.pid !== undefined) {
          if (direct.pid <= 0) {
            throw new CommandError("invalid_input", "Watch target PID must be positive");
          }
          return await resolver.byPid(direct.pid, extras);
        }
        if (direct.port !== undefined) {
          if (direct.port <= 0) {
            throw new CommandError("invalid_input", "Watch target port must be positive");
          }
          return await resolver.byPort(direct.port, extras);
        }
        if (direct.name !== undefined) {
          return await resolver.byName(direct.name, extras);
        }
      } catch (error) {
        if (error instanceof CommandError) {
          throw error;
        }
        throw new CommandError("invalid_input", error instanceof Error ? error.message : String(error));
      }
    }
    if (req.sessionId !== undefined) {
      try {
        const { id: sid, client } = this.requireSession(req, conn);
        const fn = (client as unknown as Record<string, unknown>)["resolvePerfTargetHint"];
        if (typeof fn === "function") {
          const hint = (await (fn as () => Promise<PerfTargetHint | null>).call(client)) ?? null;
          if (hint !== null) {
            return await new TargetResolver().resolveFromHint(hint, { sessionId: sid });
          }
        }
      } catch (error) {
        if (error instanceof CommandError) {
          throw error;
        }
      }
    }
    throw new CommandError(
      "invalid_input",
      "perfWatchStart requires a target with pid, port or name, or a session with a perf hint",
    );
  }

  private async startPerfWatch(
    params: Record<string, unknown>,
    req: IpcRequest,
    conn?: IpcConnection,
  ): Promise<{ watchId: string }> {
    const target = await this.resolveWatchTarget(params, req, conn);
    let signals: string[];
    let alerts: string[];
    try {
      signals = normalizeWatchSignals(params["signals"]);
      alerts = assertValidWatchAlerts(params["alerts"]);
    } catch (error) {
      throw new CommandError("invalid_input", error instanceof Error ? error.message : String(error));
    }
    const intervalMs = typeof params["intervalMs"] === "number" ? params["intervalMs"] : 1000;
    const durationMs = typeof params["durationMs"] === "number" ? params["durationMs"] : 60_000;
    const maxPoints = typeof params["maxPoints"] === "number" ? params["maxPoints"] : 10_000;
    const rawConfig = params["config"];
    const config =
      typeof rawConfig === "object" && rawConfig !== null
        ? (rawConfig as Record<string, unknown>)
        : undefined;
    if (!Number.isFinite(intervalMs) || intervalMs < 500) {
      throw new CommandError("invalid_input", "Watch interval must be at least 500ms");
    }
    if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 10 * 60_000) {
      throw new CommandError("invalid_input", "Watch duration must be 10 minutes or less");
    }
    if (!Number.isInteger(maxPoints) || maxPoints <= 0 || maxPoints > 10_000) {
      throw new CommandError("invalid_input", "Watch maxPoints must be between 1 and 10000");
    }
    this.sweepExpiredWatches();
    if (this.watchSessions.size >= MAX_WATCH_SESSIONS) {
      for (const [id, existing] of this.watchSessions) {
        if (existing.done) {
          this.watchSessions.delete(id);
          break;
        }
      }
      if (this.watchSessions.size >= MAX_WATCH_SESSIONS) {
        throw new CommandError("too_many_watches", "Too many concurrent watch sessions");
      }
    }
    const watchId = crypto.randomUUID();
    const abort = new AbortController();
    const now = Date.now();
    const session: PerfWatchSession = {
      id: watchId,
      target,
      signals,
      intervalMs,
      durationMs,
      maxPoints,
      alerts,
      points: [],
      alertsFired: [],
      degradations: [],
      done: false,
      cancelled: false,
      reason: "running",
      startedAt: now,
      lastAccessAt: now,
      abort,
      task: Promise.resolve(),
    };
    this.watchSessions.set(watchId, session);
    session.task = (async () => {
      try {
        const result = await runWatch(target, {
          signals,
          intervalMs,
          durationMs,
          maxPoints,
          alerts,
          ...(config === undefined ? {} : { config }),
          signal: abort.signal,
          onPoint: (point) => {
            session.points.push(point);
          },
        });
        session.alertsFired = result.alerts;
        session.degradations = result.degradations;
        session.cancelled = result.cancelled;
        session.reason = result.reason ?? (result.cancelled ? "cancelled" : "completed");
      } catch (error) {
        session.degradations.push({
          capability: "watch",
          reason: error instanceof Error ? error.message : String(error),
        });
        if (session.reason === "running") {
          session.reason = "failed";
        }
      } finally {
        session.done = true;
        session.doneAt = Date.now();
        session.lastAccessAt = session.doneAt;
        if (session.cancelled && session.reason !== "cancelled") {
          session.reason = "cancelled";
        }
        if (session.reason === "running") {
          session.reason = session.cancelled ? "cancelled" : "completed";
        }
      }
    })();
    return { watchId };
  }

  private pollPerfWatch(params: Record<string, unknown>): {
    points: Array<{ seq: number; point: TimelinePoint }>;
    alerts: WatchAlert[];
    degradations: Degradation[];
    done: boolean;
    cancelled: boolean;
    reason: string;
  } {
    const watchId = String(params["watchId"] ?? "");
    const afterSeq = Number(params["afterSeq"] ?? 0) || 0;
    this.sweepExpiredWatches(watchId);
    const session = this.watchSessions.get(watchId);
    if (session === undefined) {
      throw new CommandError("not_found", `Watch session '${watchId}' not found`);
    }
    session.lastAccessAt = Date.now();
    const points: Array<{ seq: number; point: TimelinePoint }> = [];
    for (let index = 0; index < session.points.length; index++) {
      const seq = index + 1;
      if (seq > afterSeq) {
        const point = session.points[index];
        if (point !== undefined) {
          points.push({ seq, point });
        }
      }
    }
    return {
      points,
      alerts: [...session.alertsFired],
      degradations: [...session.degradations],
      done: session.done,
      cancelled: session.cancelled,
      reason: session.reason,
    };
  }

  private stopPerfWatch(params: Record<string, unknown>): {
    stopped: boolean;
    done: boolean;
    cancelled: boolean;
  } {
    const watchId = String(params["watchId"] ?? "");
    this.sweepExpiredWatches(watchId);
    const session = this.watchSessions.get(watchId);
    if (session === undefined) {
      throw new CommandError("not_found", `Watch session '${watchId}' not found`);
    }
    session.lastAccessAt = Date.now();
    if (!session.done) {
      session.cancelled = true;
      session.reason = "cancelled";
      try {
        session.abort.abort();
      } catch {
        // Abort is best effort
      }
    }
    return { stopped: true, done: session.done, cancelled: session.cancelled };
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
          watchSessions: {
            count: this.watchSessions.size,
            running: Array.from(this.watchSessions.values()).filter((entry) => !entry.done).length,
            ids: Array.from(this.watchSessions.keys()),
          },
        };

      case DaemonCommands.sessions:
        return serializeValue(this.manager.listSessions());

      case DaemonCommands.debug: {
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
        if (!method || !INVOKE_WHITELIST.includes(method)) {
          throw new CommandError("method_not_allowed", `Method '${method ?? ""}' is not allowed for remote invocation`);
        }
        // Route enable/disable through the daemon-side SessionManager so the
        // simulated fallback (remove+cache / re-set) persists across CLI runs.
        if (method === "enableBreakpoint" || method === "disableBreakpoint") {
          const bpId = String(args[0] ?? "");
          if (method === "enableBreakpoint") {
            await this.manager.enableBreakpoint(bpId, sid);
          } else {
            await this.manager.disableBreakpoint(bpId, sid);
          }
          return null;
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
        const buffer = this.getBuffer(sid);
        const cursor = this.getEventCursor(sid, conn);
        const pending = buffer.since(cursor)[0];
        if (pending) {
          this.setEventCursor(sid, pending.seq, conn);
          return serializeValue(pending.event);
        }
        if (timeoutMs <= 0) return serializeValue(null);
        const buffered = await buffer.waitForAny(timeoutMs);
        if (buffered) {
          this.setEventCursor(sid, buffered.seq, conn);
        }
        return serializeValue(buffered?.event ?? null);
      }

      case DaemonCommands.await: {
        const sid = this.requireSession(req, conn).id;
        const timeoutMs = Number(params["timeoutMs"] ?? 30000) || 30000;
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
          } else {
            afterSeq = this.awaitCursors.get(sid) ?? 0;
          }
          const remaining = Math.max(0, deadline - Date.now());
          const hit = await buffer.waitForStop(afterSeq, remaining);
          if (hit && !hasExplicitSeq) {
            this.awaitCursors.set(
              sid,
              Math.max(this.awaitCursors.get(sid) ?? 0, hit.seq),
            );
          }
          return hit;
        });
        return serializeValue(buffered);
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
        return { lines, supported, protocol, dropped: buffer.dropped };
      }

      case DaemonCommands.perfResolveTarget: {
        const { id: sid, client } = this.requireSession(req, conn);
        const fn = (client as unknown as Record<string, unknown>)[
          "resolvePerfTargetHint"
        ];
        if (typeof fn !== "function") {
          throw new CommandError(
            "unsupported_operation",
            "This session does not expose a perf target hint",
          );
        }
        const hint =
          (await (fn as () => Promise<PerfTargetHint | null>).call(client)) ??
          null;
        if (hint === null) {
          return serializeValue(null);
        }
        const resolver = new TargetResolver();
        return serializeValue(
          await resolver.resolveFromHint(hint, { sessionId: sid }),
        );
      }

      case DaemonCommands.perfRun: {
        const toolName = String(params["tool"] ?? "");
        const tool = getPerfTool(toolName);
        if (tool === undefined) {
          throw new CommandError(
            "tool_not_found",
            `Unknown perf tool '${toolName}'`,
          );
        }
        const rawArgs = params["args"];
        const args = Array.isArray(rawArgs)
          ? rawArgs.map((arg) => String(arg))
          : [];
        const rawOptions = params["options"];
        const toolOptions =
          typeof rawOptions === "object" && rawOptions !== null
            ? (rawOptions as Record<string, unknown>)
            : {};

        let target: PerfTarget | undefined;
        if (req.sessionId !== undefined) {
          try {
            const { id: sid, client } = this.requireSession(req, conn);
            const fn = (client as unknown as Record<string, unknown>)[
              "resolvePerfTargetHint"
            ];
            if (typeof fn === "function") {
              const hint =
                (await (fn as () => Promise<PerfTargetHint | null>).call(
                  client,
                )) ?? null;
              if (hint !== null) {
                target = await new TargetResolver().resolveFromHint(hint, {
                  sessionId: sid,
                });
              }
            }
          } catch {
            target = undefined;
          }
        }

        const request: ToolRequest = {
          args,
          ...(target === undefined ? {} : { target }),
          ...(typeof toolOptions["timeout"] === "number"
            ? { timeout: toolOptions["timeout"] }
            : {}),
          ...(typeof toolOptions["allowDestructive"] === "boolean"
            ? { allowDestructive: toolOptions["allowDestructive"] }
            : {}),
          ...(typeof toolOptions["rawArgs"] === "boolean"
            ? { rawArgs: toolOptions["rawArgs"] }
            : {}),
          ...(typeof toolOptions["maxOutputBytes"] === "number"
            ? { maxOutputBytes: toolOptions["maxOutputBytes"] }
            : {}),
        };
        return serializeValue(await tool.run(request));
      }

      case DaemonCommands.perfArtifact: {
        const remotePath = String(params["path"] ?? "");
        const maxBytes =
          typeof params["maxBytes"] === "number"
            ? params["maxBytes"]
            : 32 * 1024 * 1024;
        return serializeValue(await this.readPerfArtifact(remotePath, maxBytes));
      }

      case DaemonCommands.perfWatchStart: {
        return serializeValue(await this.startPerfWatch(params, req, conn));
      }

      case DaemonCommands.perfWatchPoll: {
        return serializeValue(this.pollPerfWatch(params));
      }

      case DaemonCommands.perfWatchStop: {
        return serializeValue(this.stopPerfWatch(params));
      }

      case DaemonCommands.shutdown: {
        setTimeout(() => {
          void this.stop();
        }, 10);
        return { shuttingDown: true };
      }

      default:
        throw new CommandError("unknown_command", `Unknown command '${req.command}'`);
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
