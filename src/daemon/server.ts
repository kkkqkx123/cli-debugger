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
import { SessionManager } from "../session/manager.js";
import { getRegisteredProtocols } from "../protocol/client.js";
import type { DebugConfig, DebugEvent } from "../types/index.js";
import type { DebugProtocol } from "../protocol/base.js";
import { createIpcServer, resolveSocketPath } from "../ipc/index.js";
import type { IpcServerHandle, IpcConnection } from "../ipc/index.js";
import { EventBuffer, STOP_EVENT_TYPES } from "./eventBuffer.js";
import {
  DaemonCommands,
  INVOKE_WHITELIST,
  PROTOCOL_VERSION,
  serializeValue,
} from "./protocol.js";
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

// ─── DaemonServer ────────────────────────────────────────────────────────────

export class DaemonServer {
  private manager: SessionManager;
  private buffers = new Map<string, EventBuffer>();
  private outputCursors = new Map<string, number>();
  /** Server-side await cursor per session (persists across client connections) */
  private awaitCursors = new Map<string, number>();
  /** Consume cursor for the `waitForEvent` command per session */
  private eventCursors = new Map<string, number>();
  private handle: IpcServerHandle | null = null;
  private running = false;
  private pollPromise: Promise<void> | null = null;
  private capacity: number;
  private pollIntervalMs: number;
  private idleTimeoutMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private _socketPath: string;
  private startedAt = Date.now();
  private onStoppedCallback: (() => void) | undefined;
  /** Session explicitly bound to an IPC connection by `attach`/`debug` */
  private boundSessions = new WeakMap<IpcConnection, string>();

  constructor(options: DaemonServerOptions = {}, manager?: SessionManager) {
    this.manager = manager ?? new SessionManager();
    this.capacity = options.eventBufferCapacity ?? 1000;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 0;
    this._socketPath = resolveSocketPath(options.socketPath);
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
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    await this.manager.closeAllSessions();
    this.buffers.clear();
    this.outputCursors.clear();
    this.awaitCursors.clear();
    this.eventCursors.clear();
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

  // ─── Event Polling ───

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.idleTimeoutMs > 0) {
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
        await sleep(50);
        continue;
      }
      await Promise.all(sessions.map(({ id, client }) => this.pollSession(id, client)));
    }
  }

  private async pollSession(id: string, client: DebugProtocol): Promise<void> {
    if (!this.running) return;
    try {
      const drain = (client as { drainEvents?: () => DebugEvent[] }).drainEvents;
      const drained = typeof drain === "function" ? drain.call(client) : [];
      if (drained.length > 0) {
        const buffer = this.getBuffer(id);
        for (const event of drained) buffer.push(event);
        return;
      }
      const event = await client.waitForEvent(this.pollIntervalMs);
      if (event && this.running) {
        this.getBuffer(id).push(event as DebugEvent);
        if (typeof drain === "function") {
          const more = drain.call(client);
          if (more.length > 0) {
            const buffer = this.getBuffer(id);
            for (const extra of more) buffer.push(extra);
          }
        }
      }
    } catch {
      // Poll failures are non-fatal; retried on the next iteration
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
    } catch {
      // Connection may have closed mid-request
    }
  }

  private async handleRequest(req: IpcRequest, conn?: IpcConnection): Promise<IpcResponse> {
    this.resetIdleTimer();
    const sid = this.resolveSessionId(req, conn);
    try {
      const result = await this.dispatch(req, conn);
      return {
        id: req.id,
        ok: true,
        result,
        seq: this.latestSeq(sid),
      };
    } catch (err) {
      const code = err instanceof CommandError ? err.code : "internal_error";
      const message = err instanceof Error ? err.message : String(err);
      return { id: req.id, ok: false, error: { code, message }, seq: this.latestSeq(sid) };
    }
  }

  private latestSeq(sessionId?: string): number {
    const sid = sessionId ?? this.manager.getCurrentSessionId();
    return sid ? this.buffers.get(sid)?.latest()?.seq ?? 0 : 0;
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

  /** Keep the event and await cursors from re-delivering the same stop event. */
  private recordEventCursor(sessionId: string, seq: number, type: string): void {
    this.eventCursors.set(
      sessionId,
      Math.max(this.eventCursors.get(sessionId) ?? 0, seq),
    );
    if (STOP_EVENT_TYPES.includes(type)) {
      this.awaitCursors.set(
        sessionId,
        Math.max(this.awaitCursors.get(sessionId) ?? 0, seq),
      );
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
        };

      case DaemonCommands.sessions:
        return serializeValue(this.manager.listSessions());

      case DaemonCommands.debug: {
        const config = params["config"] as DebugConfig | undefined;
        if (!config) {
          throw new CommandError("invalid_params", "debug requires a config parameter");
        }
        const sessionId = await this.manager.createSession(config);
        this.buffers.set(sessionId, new EventBuffer(this.capacity));
        this.outputCursors.set(sessionId, 0);
        if (conn) this.boundSessions.set(conn, sessionId);
        const client = this.manager.getClient(sessionId);
        return {
          sessionId,
          protocol: client?.protocolName() ?? config.protocol,
          languages: client?.supportedLanguages() ?? [],
          connected: client?.isConnected() ?? false,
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
        await this.manager.closeSession(sid);
        if (conn) this.boundSessions.delete(conn);
        this.buffers.delete(sid);
        this.outputCursors.delete(sid);
        this.awaitCursors.delete(sid);
        this.eventCursors.delete(sid);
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
        const cursor = this.eventCursors.get(sid) ?? 0;
        const pending = buffer.since(cursor)[0];
        if (pending) {
          this.recordEventCursor(sid, pending.seq, pending.event.type);
          return serializeValue(pending.event);
        }
        if (timeoutMs <= 0) return serializeValue(null);
        const buffered = await buffer.waitForAny(timeoutMs);
        if (buffered) {
          this.recordEventCursor(sid, buffered.seq, buffered.event.type);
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
        const buffer = this.getBuffer(sid);
        let afterSeq: number;
        if (hasExplicitSeq) {
          afterSeq = Number(params["afterSeq"]) || 0;
        } else if (mode === "all") {
          afterSeq = 0;
        } else if (mode === "new") {
          afterSeq = buffer.latest()?.seq ?? 0;
        } else {
          afterSeq = this.awaitCursors.get(sid) ?? 0;
        }
        const buffered = await buffer.waitForStop(afterSeq, timeoutMs);
        if (buffered) {
          this.recordEventCursor(sid, buffered.seq, buffered.event.type);
          if (!hasExplicitSeq) {
            this.awaitCursors.set(
              sid,
              Math.max(this.awaitCursors.get(sid) ?? 0, buffered.seq),
            );
          }
        }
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
        const supported = ["py-debug", "debugpy", "js-debug", "dap"].includes(protocol);
        const buffer = this.getBuffer(sid);
        const cursor = this.outputCursors.get(sid) ?? 0;
        const lines: string[] = [];
        let newCursor = cursor;
        for (const buffered of buffer.since(cursor)) {
          if (buffered.event.type === "output" && buffered.event.data != null) {
            const data = buffered.event.data;
            if (Array.isArray(data)) {
              for (const d of data) lines.push(String(d));
            } else {
              lines.push(String(data));
            }
          }
          newCursor = Math.max(newCursor, buffered.seq);
        }
        this.outputCursors.set(sid, newCursor);
        return { lines, supported, protocol };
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
