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
import type { DebugConfig, DebugEvent } from "../types/index.js";
import { createIpcServer, resolveSocketPath } from "../ipc/index.js";
import type { IpcServerHandle, IpcConnection } from "../ipc/index.js";
import { EventBuffer } from "./eventBuffer.js";
import {
  DaemonCommands,
  INVOKE_WHITELIST,
  serializeValue,
} from "./protocol.js";
import type { IpcRequest, IpcResponse } from "./protocol.js";

// ─── Options ─────────────────────────────────────────────────────────────────

export interface DaemonServerOptions {
  /** Socket path (defaults to resolveSocketPath()) */
  socketPath?: string;
  /** Per-session event buffer capacity (default 1000) */
  eventBufferCapacity?: number;
  /** Event poll interval per session in milliseconds (default 200) */
  pollIntervalMs?: number;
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
  private handle: IpcServerHandle | null = null;
  private running = false;
  private pollPromise: Promise<void> | null = null;
  private capacity: number;
  private pollIntervalMs: number;
  private _socketPath: string;
  private startedAt = Date.now();
  private onStoppedCallback: (() => void) | undefined;

  constructor(options: DaemonServerOptions = {}, manager?: SessionManager) {
    this.manager = manager ?? new SessionManager();
    this.capacity = options.eventBufferCapacity ?? 1000;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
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
    return { socketPath: this.socketPath };
  }

  /**
   * Stop the daemon: close all sessions, stop polling, close the listener.
   */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    await this.manager.closeAllSessions();
    this.buffers.clear();
    this.outputCursors.clear();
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
      for (const { id, client } of sessions) {
        if (!this.running) break;
        try {
          const event = await client.waitForEvent(this.pollIntervalMs);
          if (event) {
            this.getBuffer(id).push(event as DebugEvent);
          }
        } catch {
          // Poll failures are non-fatal; retry on the next iteration
        }
      }
      if (sessions.length === 0) {
        await sleep(50);
      }
    }
  }

  // ─── Request Handling ───

  private async handleConnectionMessage(conn: IpcConnection, msg: unknown): Promise<void> {
    const req = msg as IpcRequest;
    if (!req || typeof req.id !== "number" || typeof req.command !== "string") {
      return;
    }
    const response = await this.handleRequest(req);
    try {
      conn.send(response);
    } catch {
      // Connection may have closed mid-request
    }
  }

  private async handleRequest(req: IpcRequest): Promise<IpcResponse> {
    try {
      const result = await this.dispatch(req);
      return {
        id: req.id,
        ok: true,
        result,
        seq: this.latestSeq(req.sessionId),
      };
    } catch (err) {
      const code = err instanceof CommandError ? err.code : "internal_error";
      const message = err instanceof Error ? err.message : String(err);
      return { id: req.id, ok: false, error: { code, message }, seq: this.latestSeq(req.sessionId) };
    }
  }

  private latestSeq(sessionId?: string): number {
    const sid = sessionId ?? this.manager.getCurrentSessionId();
    return sid ? this.buffers.get(sid)?.latest()?.seq ?? 0 : 0;
  }

  private resolveSessionId(req: IpcRequest): string | undefined {
    return req.sessionId ?? this.manager.getCurrentSessionId();
  }

  private requireSession(sessionId?: string): { id: string; client: NonNullable<ReturnType<SessionManager["getClient"]>> } {
    const sid = this.resolveSessionId({ id: 0, command: "", sessionId });
    if (!sid) {
      throw new CommandError("no_session", "No active session");
    }
    const client = this.manager.getClient(sid);
    if (!client) {
      throw new CommandError("session_not_found", `Session '${sid}' not found`);
    }
    return { id: sid, client };
  }

  private async dispatch(req: IpcRequest): Promise<unknown> {
    const params = req.params ?? {};

    switch (req.command) {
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
        const client = this.manager.getClient(sessionId);
        return {
          sessionId,
          protocol: client?.protocolName() ?? config.protocol,
          languages: client?.supportedLanguages() ?? [],
          connected: client?.isConnected() ?? false,
        };
      }

      case DaemonCommands.stop: {
        const sid = this.resolveSessionId(req);
        if (!sid) {
          throw new CommandError("no_session", "No active session to stop");
        }
        await this.manager.closeSession(sid);
        this.buffers.delete(sid);
        this.outputCursors.delete(sid);
        return { stopped: sid };
      }

      case DaemonCommands.invoke: {
        const { client } = this.requireSession(req.sessionId);
        const method = params["method"] as string | undefined;
        const args = (params["args"] as unknown[] | undefined) ?? [];
        if (!method || !INVOKE_WHITELIST.includes(method)) {
          throw new CommandError("method_not_allowed", `Method '${method ?? ""}' is not allowed for remote invocation`);
        }
        const fn = (client as unknown as Record<string, unknown>)[method];
        if (typeof fn !== "function") {
          throw new CommandError("unsupported_operation", `Method '${method}' is not supported by this session`);
        }
        return serializeValue(await (fn as (...a: unknown[]) => unknown).apply(client, args));
      }

      case DaemonCommands.waitForEvent: {
        const sid = this.requireSession(req.sessionId).id;
        const timeoutMs = Number(params["timeoutMs"] ?? 0) || 0;
        const buffered = await this.getBuffer(sid).waitForAny(timeoutMs);
        return serializeValue(buffered?.event ?? null);
      }

      case DaemonCommands.await: {
        const sid = this.requireSession(req.sessionId).id;
        const afterSeq = Number(params["afterSeq"] ?? 0) || 0;
        const timeoutMs = Number(params["timeoutMs"] ?? 30000) || 30000;
        const buffered = await this.getBuffer(sid).waitForStop(afterSeq, timeoutMs);
        return serializeValue(buffered);
      }

      case DaemonCommands.events: {
        const sid = this.requireSession(req.sessionId).id;
        const since = Number(params["since"] ?? 0) || 0;
        return serializeValue(this.getBuffer(sid).since(since));
      }

      case DaemonCommands.output: {
        const sid = this.requireSession(req.sessionId).id;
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
        return { lines };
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
