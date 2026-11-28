/**
 * Daemon Client
 *
 * Request/response client for the DaemonServer IPC protocol.
 * Tracks the server's event-buffer sequence watermark (`lastSeq`) so that
 * `awaitStop()` waits for events that occurred after the last observed one.
 */

import { createIpcConnection, resolveSocketPath } from "../ipc/index.js";
import type { IpcConnection } from "../ipc/index.js";
import { DaemonCommands, deserializeValue } from "./protocol.js";
import type { IpcRequest, IpcResponse } from "./protocol.js";

// ─── Errors ──────────────────────────────────────────────────────────────────

/** Error returned by the daemon for a failed request */
export class DaemonError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "DaemonError";
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// ─── DaemonClient ────────────────────────────────────────────────────────────

export class DaemonClient {
  private conn: IpcConnection;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private requestTimeoutMs: number;
  private _lastSeq = 0;

  private constructor(conn: IpcConnection, requestTimeoutMs: number) {
    this.conn = conn;
    this.requestTimeoutMs = requestTimeoutMs;
    this.conn.onData((msg) => this.handleMessage(msg as IpcResponse));
  }

  /**
   * Connect to a running daemon.
   * @param socketPath - Socket path (defaults to CLI_DEBUGGER_SOCK or platform default)
   * @param timeoutMs - Per-request timeout in milliseconds (default 30000)
   */
  static async connect(socketPath?: string, timeoutMs = 30000): Promise<DaemonClient> {
    const conn = await createIpcConnection(resolveSocketPath(socketPath));
    return new DaemonClient(conn, timeoutMs);
  }

  /** Latest event-buffer sequence watermark reported by the daemon */
  get lastSeq(): number {
    return this._lastSeq;
  }

  /**
   * Send a command and wait for its response.
   * @param command - Command name (see DaemonCommands)
   * @param params - Command parameters
   * @param sessionId - Target session (defaults to the daemon's current session)
   */
  request(
    command: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DaemonError("timeout", `Daemon request '${command}' timed out`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });

      const req: IpcRequest = { id, command, params, sessionId };
      try {
        this.conn.send(req);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new DaemonError("connection_closed", err instanceof Error ? err.message : String(err)));
      }
    });
  }

  /**
   * Wait for the next stop event (breakpoint hit, pause, exception...)
   * that occurred after the last observed sequence number.
   * @param timeoutMs - Maximum time to wait (default 30000)
   * @param sessionId - Target session
   */
  awaitStop(timeoutMs = 30000, sessionId?: string): Promise<unknown> {
    return this.request(
      DaemonCommands.await,
      { afterSeq: this._lastSeq, timeoutMs },
      sessionId,
    );
  }

  /**
   * Fetch buffered events after a sequence number.
   * @param since - Sequence watermark (default 0 for all buffered events)
   * @param sessionId - Target session
   */
  events(since = 0, sessionId?: string): Promise<unknown> {
    return this.request(DaemonCommands.events, { since }, sessionId);
  }

  /**
   * Drain program output lines recorded since the previous call.
   * @param sessionId - Target session
   */
  output(sessionId?: string): Promise<{ lines: string[] }> {
    return this.request(DaemonCommands.output, {}, sessionId) as Promise<{ lines: string[] }>;
  }

  /** Query daemon status (sessions, uptime, socket path) */
  status(): Promise<Record<string, unknown>> {
    return this.request(DaemonCommands.status) as Promise<Record<string, unknown>>;
  }

  /** Check daemon liveness */
  ping(): Promise<{ pong: boolean; pid: number }> {
    return this.request(DaemonCommands.ping) as Promise<{ pong: boolean; pid: number }>;
  }

  /** Shut the daemon down and close this connection */
  async shutdown(): Promise<void> {
    try {
      await this.request(DaemonCommands.shutdown);
    } finally {
      this.close();
    }
  }

  /**
   * Called by DaemonProtocolClient when a remote session is closed, so the
   * client stops treating the (now invalid) session as the current one.
   */
  notifySessionClosed(_sessionId: string): void {
    this._lastSeq = 0;
  }

  /** Close the IPC connection and reject all pending requests */
  close(): void {
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reject(new DaemonError("connection_closed", "Daemon connection closed"));
    }
    this.conn.close();
  }

  private handleMessage(res: IpcResponse): void {
    if (!res || typeof res.id !== "number") return;
    const entry = this.pending.get(res.id);
    if (!entry) return;
    this.pending.delete(res.id);
    clearTimeout(entry.timer);

    if (typeof res.seq === "number" && res.seq > this._lastSeq) {
      this._lastSeq = res.seq;
    }

    if (res.ok) {
      entry.resolve(deserializeValue(res.result));
    } else {
      entry.reject(
        new DaemonError(res.error?.code ?? "unknown", res.error?.message ?? "Unknown daemon error"),
      );
    }
  }
}
