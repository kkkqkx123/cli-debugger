/**
 * Daemon Client
 *
 * Request/response client for the DaemonServer IPC protocol.
 * Tracks per-session event-buffer sequence watermarks so that explicit
 * `awaitStop(afterSeq)` calls wait for events after the last observed one.
 * When no watermark is available (fresh CLI process, no explicit session),
 * the server-side await cursor is used instead, which persists across
 * client connections.
 */

import fs from "node:fs";
import { createIpcConnection, resolveSocketPath, resolveTokenPath } from "../ipc/index.js";
import type { IpcConnection } from "../ipc/index.js";
import { deserializeAPIError, isSerializedAPIError } from "../protocol/errors.js";
import { DaemonCommands, PROTOCOL_VERSION, deserializeValue } from "./protocol.js";
import type { AwaitMode, IpcRequest, IpcResponse } from "./protocol.js";

/** Options for awaiting a stop event (preferred over positional arguments) */
export interface AwaitStopOptions {
  /** Maximum time to wait in milliseconds (default: 30000) */
  timeoutMs?: number;
  /** Target session (defaults to the daemon active session) */
  sessionId?: string;
  /** Explicit sequence watermark (overrides the per-session watermark) */
  afterSeq?: number;
  /** Await mode: "since" (default), "new" or "all" */
  mode?: AwaitMode;
  /** Abort signal to release the await early */
  signal?: AbortSignal;
}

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

  /** Convert to JSON-serializable object */
  toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message };
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  sessionId?: string;
  /** Whether this request is an `await` — only those advance the watermark */
  isAwait?: boolean;
}

// ─── DaemonClient ────────────────────────────────────────────────────────────

export class DaemonClient {
  private conn: IpcConnection;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private requestTimeoutMs: number;
  private lastSeqBySession = new Map<string, number>();
  private disconnectHandlers: Array<() => void> = [];
  private closed = false;

  private constructor(conn: IpcConnection, requestTimeoutMs: number) {
    this.conn = conn;
    this.requestTimeoutMs = requestTimeoutMs;
    this.conn.onData((msg) => this.handleMessage(msg as IpcResponse));
    this.conn.onClose(() => {
      // Mark the client closed so requests issued after the transport
      // dropped fail immediately instead of waiting for the full timeout.
      this.closed = true;
      // Reject in-flight requests immediately instead of letting them
      // run into the request timeout.
      this.rejectPending(new DaemonError("connection_closed", "Daemon connection closed"));
      for (const cb of this.disconnectHandlers) {
        try {
          cb();
        } catch {
          // Listener errors must not break the disconnect path
        }
      }
    });
  }

  /**
   * Connect to a running daemon.
   * @param socketPath - Socket path (defaults to CLI_DEBUGGER_SOCK or platform default)
   * @param timeoutMs - Per-request timeout in milliseconds (default 30000)
   */
  static async connect(socketPath?: string, timeoutMs = 30000): Promise<DaemonClient> {
    const resolvedSocket = resolveSocketPath(socketPath);
    const conn = await createIpcConnection(resolvedSocket);
    const client = new DaemonClient(conn, timeoutMs);
    const token = readToken(resolvedSocket);
    try {
      const hello = (await client.request(
        DaemonCommands.hello,
        { protocolVersion: PROTOCOL_VERSION, ...(token ? { token } : {}) },
        undefined,
        Math.min(timeoutMs, 5000),
      )) as { protocolVersion?: number };
      if (hello.protocolVersion !== PROTOCOL_VERSION) {
        throw new DaemonError(
          "protocol_mismatch",
          `Daemon protocol version ${hello.protocolVersion ?? "unknown"} does not match client version ${PROTOCOL_VERSION}. Restart the daemon.`,
        );
      }
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  /** Register a callback invoked when the IPC connection drops */
  onClose(cb: () => void): void {
    this.disconnectHandlers.push(cb);
  }

  /** Highest event-buffer sequence watermark observed for any session */
  get lastSeq(): number {
    let max = 0;
    for (const seq of this.lastSeqBySession.values()) {
      if (seq > max) max = seq;
    }
    return max;
  }

  /**
   * Send a command and wait for its response.
   * @param command - Command name (see DaemonCommands)
   * @param params - Command parameters
   * @param sessionId - Target session (defaults to the daemon's current session)
   * @param timeoutMs - Per-request timeout in milliseconds
   * @param signal - Optional cancellation signal; aborting resolves with null
   *   instead of rejecting. The server response is ignored once cancelled.
   */
  request(
    command: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = this.requestTimeoutMs,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new DaemonError("connection_closed", "Daemon connection closed"),
      );
    }
    if (signal?.aborted) {
      return Promise.resolve(null);
    }
    return new Promise<unknown>((resolve, reject) => {
      const id = this.nextId++;
      let settled = false;
      const finishResolve = (value: unknown): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      };
      const onAbort = (): void => {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          finishResolve(null);
        }
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        finishReject(new DaemonError("timeout", `Daemon request '${command}' timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve: finishResolve, reject: finishReject, timer, sessionId, isAwait: command === DaemonCommands.await });

      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const req: IpcRequest = { id, command, params, sessionId };
      try {
        this.conn.send(req);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        finishReject(new DaemonError("connection_closed", err instanceof Error ? err.message : String(err)));
      }
    });
  }

  /**
   * Wait for the next stop event (breakpoint hit, pause, exception...).
   *
   * Watermark resolution order:
   * 1. Explicit `afterSeq` — stateless usage (multiple consumers, SDK).
   * 2. Per-session watermark tracked on this client (when `sessionId` is given).
   * 3. Server-side await cursor — persists across client connections, so a
   *    fresh CLI process waits for events after the last consumed one.
   *
   * @param options - Wait parameters (preferred over positional arguments)
   */
  awaitStop(options?: AwaitStopOptions): Promise<unknown>;
  /** @deprecated Use `awaitStop(options)` */
  awaitStop(
    timeoutMs?: number,
    sessionId?: string,
    afterSeq?: number,
    mode?: AwaitMode,
    signal?: AbortSignal,
  ): Promise<unknown>;
  awaitStop(
    optionsOrTimeoutMs?: AwaitStopOptions | number,
    sessionId?: string,
    afterSeq?: number,
    mode: AwaitMode = "since",
    signal?: AbortSignal,
  ): Promise<unknown> {
    let resolvedTimeoutMs = 30000;
    let resolvedSessionId = sessionId;
    let resolvedAfterSeq = afterSeq;
    let resolvedMode = mode;
    let resolvedSignal = signal;
    if (typeof optionsOrTimeoutMs === "object" && optionsOrTimeoutMs !== null) {
      const o = optionsOrTimeoutMs;
      resolvedTimeoutMs = o.timeoutMs ?? 30000;
      resolvedSessionId = o.sessionId;
      resolvedAfterSeq = o.afterSeq;
      resolvedMode = o.mode ?? "since";
      resolvedSignal = o.signal;
    } else if (typeof optionsOrTimeoutMs === "number") {
      resolvedTimeoutMs = optionsOrTimeoutMs;
    }
    return this.awaitStopInternal(
      resolvedTimeoutMs,
      resolvedSessionId,
      resolvedAfterSeq,
      resolvedMode,
      resolvedSignal,
    );
  }

  private awaitStopInternal(
    timeoutMs: number,
    sessionId?: string,
    afterSeq?: number,
    mode: AwaitMode = "since",
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.resolve(null);
    }
    const localWatermark =
      mode === "since" && sessionId !== undefined
        ? this.lastSeqBySession.get(sessionId)
        : undefined;
    const explicit = afterSeq ?? localWatermark;
    const params: Record<string, unknown> = { timeoutMs, mode };
    if (explicit !== undefined) {
      params["afterSeq"] = explicit;
    }
    // The client-side timer must outlive the server-side wait; otherwise a
    // default 30s await races the 30s request timeout and reports a client
    // timeout instead of a normal no-event result.
    const pending = this.request(
      DaemonCommands.await,
      params,
      sessionId,
      Math.max(timeoutMs + 5000, 10000),
      signal,
    );
    if (signal !== undefined) {
      // Ask the server to release the active await so the per-session await
      // chain is not blocked until the (possibly very long) deadline.
      signal.addEventListener(
        "abort",
        () => {
          void this.request(DaemonCommands.awaitCancel, {}, sessionId, 5000).catch(() => {
            // Cancellation is best effort.
          });
        },
        { once: true },
      );
    }
    return pending;
  }

  /**
   * Request a logpoint auto-continue on the daemon side. The daemon serializes
   * these per session and skips the resume when the target has already been
   * resumed, so concurrent logpoint consumers cannot double-continue.
   */
  logpointContinue(threadId?: string, sessionId?: string): Promise<{ continued: boolean }> {
    return this.request(
      DaemonCommands.logpointContinue,
      threadId !== undefined ? { threadId } : {},
      sessionId,
    ) as Promise<{ continued: boolean }>;
  }

  /**
   * Read the latest event sequence number for a session without consuming
   * any event. Useful for capturing a watermark before resuming execution.
   */
  async latestSeq(sessionId?: string): Promise<number> {
    const result = (await this.request(DaemonCommands.seq, {}, sessionId)) as { seq?: number };
    return typeof result.seq === "number" ? result.seq : 0;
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
  output(sessionId?: string): Promise<{
    lines: string[];
    supported: boolean;
    protocol: string;
    dropped: number;
  }> {
    return this.request(DaemonCommands.output, {}, sessionId) as Promise<{
      lines: string[];
      supported: boolean;
      protocol: string;
      dropped: number;
    }>;
  }

  /** Start continuous perf sampling on the daemon host */
  startPerfWatch(params: Record<string, unknown>, sessionId?: string): Promise<{ watchId: string }> {
    return this.request(DaemonCommands.perfWatchStart, params, sessionId) as Promise<{
      watchId: string;
    }>;
  }

  /** Poll new timeline points and alerts for a watch session */
  pollPerfWatch(
    watchId: string,
    afterSeq = 0,
    sessionId?: string,
  ): Promise<{
    points: Array<{ seq: number; point: Record<string, unknown> }>;
    alerts: Array<{ expression: string; at: number; value: number }>;
    degradations: Array<{ capability: string; reason: string }>;
    done: boolean;
    cancelled: boolean;
    reason: string;
  }> {
    return this.request(
      DaemonCommands.perfWatchPoll,
      { watchId, afterSeq },
      sessionId,
    ) as Promise<{
      points: Array<{ seq: number; point: Record<string, unknown> }>;
      alerts: Array<{ expression: string; at: number; value: number }>;
      degradations: Array<{ capability: string; reason: string }>;
      done: boolean;
      cancelled: boolean;
      reason: string;
    }>;
  }

  /** Cancel a watch session; idempotent */
  stopPerfWatch(
    watchId: string,
    sessionId?: string,
  ): Promise<{ stopped: boolean; done: boolean; cancelled: boolean }> {
    return this.request(DaemonCommands.perfWatchStop, { watchId }, sessionId) as Promise<{
      stopped: boolean;
      done: boolean;
      cancelled: boolean;
    }>;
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
   * client drops the (now invalid) session's tracked watermark.
   */
  notifySessionClosed(sessionId: string): void {
    this.lastSeqBySession.delete(sessionId);
  }

  /** Close the IPC connection and reject all pending requests */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectPending(new DaemonError("connection_closed", "Daemon connection closed"));
    this.conn.close();
  }

  private rejectPending(err: DaemonError): void {
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  private handleMessage(res: IpcResponse): void {
    if (!res || typeof res.id !== "number") return;
    const entry = this.pending.get(res.id);
    if (!entry) return;
    this.pending.delete(res.id);
    clearTimeout(entry.timer);

    const sid = entry.sessionId;
    if (entry.isAwait && sid && typeof res.seq === "number" && res.seq > (this.lastSeqBySession.get(sid) ?? 0)) {
      this.lastSeqBySession.set(sid, res.seq);
    }

    if (res.ok) {
      entry.resolve(deserializeValue(res.result));
    } else {
      const payload = res.error;
      if (payload && isSerializedAPIError(payload)) {
        // The server forwarded a structured APIError from the protocol
        // layer — rebuild it so type/code/context survive the IPC trip.
        entry.reject(deserializeAPIError(payload));
      } else {
        entry.reject(
          new DaemonError(payload?.code ?? "unknown", payload?.message ?? "Unknown daemon error"),
        );
      }
    }
  }
}

function readToken(socketPath: string): string | undefined {
  try {
    const value = fs.readFileSync(resolveTokenPath(socketPath), "utf8").trim();
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}
