/**
 * CDP (Chrome DevTools Protocol) transport over WebSocket
 *
 * Node.js exposes its inspector as a CDP endpoint (--inspect / --inspect-brk).
 * Discovery uses the HTTP /json/list endpoint to resolve the target's
 * webSocketDebuggerUrl, then speaks JSON-RPC over the WebSocket.
 */

import * as http from "node:http";
import * as https from "node:https";
import WebSocket from "ws";
import { APIError, ErrorType, ErrorCodes } from "../protocol/errors.js";

/** A CDP protocol message (request, response or event) */
export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** Target info returned by the /json/list discovery endpoint */
interface CdpTargetInfo {
  type?: string;
  webSocketDebuggerUrl?: string;
}

/** Escape a string for use inside a RegExp */
export function escapeRegexSpecialChars(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Discover the inspector's WebSocket URL via HTTP /json/list */
async function discoverWebSocketUrl(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<string> {
  const transport = host === "127.0.0.1" || host === "localhost" ? http : https;
  const url = `http://${host}:${port}/json/list`;
  return new Promise<string>((resolve, reject) => {
    const req = transport.get(url, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk.toString("utf8");
      });
      res.on("end", () => {
        try {
          const targets = JSON.parse(body) as CdpTargetInfo[];
          const page = targets.find((t) => t.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) {
            resolve(page.webSocketDebuggerUrl);
            return;
          }
          reject(
            new APIError(
              ErrorType.ConnectionError,
              ErrorCodes.ConnectionFailed,
              `No debuggable target found at ${host}:${port}`,
              { host, port },
            ),
          );
        } catch (err) {
          reject(
            new APIError(
              ErrorType.ConnectionError,
              ErrorCodes.ConnectionFailed,
              `Invalid discovery response from ${url}`,
              { url },
              err instanceof Error ? err : undefined,
            ),
          );
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      reject(
        new APIError(
          ErrorType.ConnectionError,
          ErrorCodes.ConnectionTimeout,
          `Discovery request to ${url} timed out`,
          { url, timeout: timeoutMs },
        ),
      );
    });
    req.on("error", (err) => {
      reject(
        new APIError(
          ErrorType.ConnectionError,
          ErrorCodes.ConnectionFailed,
          `Failed to reach inspector discovery endpoint at ${host}:${port}`,
          { host, port },
          err,
        ),
      );
    });
  });
}

/**
 * CDP transport: WebSocket connection with request/response correlation.
 */
export class CdpTransport {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (result: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private eventHandlers = new Map<string, (params: Record<string, unknown>) => void>();
  private connected = false;
  private readonly host: string;
  private readonly port: number;
  private readonly timeout: number;

  constructor(host: string, port: number, timeout: number) {
    this.host = host;
    this.port = port;
    this.timeout = timeout;
  }

  /**
   * Discover the inspector endpoint and open the WebSocket connection.
   * Retries discovery a few times to tolerate slow inspector startup.
   * @param retries - Number of discovery retries (500ms apart)
   */
  async connect(retries = 5): Promise<void> {
    if (this.connected) return;
    let wsUrl: string | null = null;
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        wsUrl = await discoverWebSocketUrl(this.host, this.port, this.timeout);
        break;
      } catch (err) {
        lastError = err;
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    }
    if (!wsUrl) {
      throw lastError instanceof Error
        ? lastError
        : new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.ConnectionFailed,
            `Could not discover inspector endpoint at ${this.host}:${this.port}`,
            { host: this.host, port: this.port },
          );
    }

    await new Promise<void>((resolve, reject) => {
      const url = wsUrl;
      const ws = new WebSocket(url, { handshakeTimeout: this.timeout });
      this.ws = ws;
      const timer = setTimeout(() => {
        ws.terminate();
        reject(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.ConnectionTimeout,
            `WebSocket handshake with ${wsUrl} timed out`,
            { url: wsUrl, timeout: this.timeout },
          ),
        );
      }, this.timeout);

      ws.on("open", () => {
        clearTimeout(timer);
        this.connected = true;
        resolve();
      });
      ws.on("message", (data) => {
        try {
          const message = JSON.parse(String(data)) as CdpMessage;
          this.dispatch(message);
        } catch {
          // Malformed message; ignore
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        this.rejectAllPending();
        if (!this.connected) {
          reject(
            new APIError(
              ErrorType.ConnectionError,
              ErrorCodes.ConnectionFailed,
              `WebSocket connection to ${wsUrl} failed`,
              { url: wsUrl },
              err,
            ),
          );
        }
      });
      ws.on("close", () => {
        this.connected = false;
        this.rejectAllPending();
      });
    });
  }

  isConnected(): boolean {
    return this.connected && this.ws !== null;
  }

  /**
   * Send a CDP command and wait for its result.
   * @param method - CDP method name (e.g. "Debugger.resume")
   * @param params - Method parameters
   */
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.ws || !this.connected) {
      return Promise.reject(
        new APIError(
          ErrorType.ConnectionError,
          ErrorCodes.ConnectionClosed,
          "Not connected to the CDP inspector",
        ),
      );
    }
    const id = this.nextId++;
    const ws = this.ws;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.Timeout,
            `CDP request '${method}' timed out after ${this.timeout}ms`,
            { method, id, timeout: this.timeout },
          ),
        );
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params: params ?? {} }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.ConnectionClosed,
            `Failed to send CDP request '${method}'`,
            { method, id },
            err instanceof Error ? err : undefined,
          ),
        );
      }
    });
  }

  /** Fire-and-forget send: errors are ignored. */
  sendIgnoreErrors(method: string, params?: Record<string, unknown>): void {
    this.send(method, params).catch(() => {});
  }

  /** Register a handler for a CDP event (e.g. "Debugger.paused") */
  onEvent(method: string, handler: (params: Record<string, unknown>) => void): void {
    this.eventHandlers.set(method, handler);
  }

  /** Close the WebSocket connection. */
  async close(): Promise<void> {
    this.connected = false;
    const ws = this.ws;
    this.ws = null;
    this.rejectAllPending();
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore
      }
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        if (ws.readyState === WebSocket.CLOSED) {
          done();
          return;
        }
        ws.once("close", done);
        setTimeout(() => {
          try {
            ws.terminate();
          } catch {
            // Ignore
          }
          resolve();
        }, 2000);
      });
    }
  }

  private dispatch(message: CdpMessage): void {
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new APIError(
            ErrorType.CommandError,
            ErrorCodes.ProtocolError,
            message.error.message || `CDP request failed`,
            { id: message.id },
          ),
        );
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (message.method) {
      const handler = this.eventHandlers.get(message.method);
      if (handler) {
        handler(message.params ?? {});
      }
    }
  }

  private rejectAllPending(): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(
        new APIError(
          ErrorType.ConnectionError,
          ErrorCodes.ConnectionClosed,
          "Connection closed",
        ),
      );
    }
    this.pending.clear();
  }
}
