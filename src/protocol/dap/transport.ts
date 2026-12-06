/**
 * DAP (Debug Adapter Protocol) Transport Layer
 *
 * Implements the DAP wire protocol over TCP:
 *   Content-Length: {length}\r\n\r\n{json-body}
 */

import * as net from "node:net";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";

/** DAP message types */
export interface DAPRequest {
  seq: number;
  type: "request";
  command: string;
  arguments?: unknown;
}

export interface DAPResponse {
  seq: number;
  type: "response";
  request_seq: number;
  command: string;
  success: boolean;
  message?: string;
  body?: unknown;
}

export interface DAPEvent {
  seq: number;
  type: "event";
  event: string;
  body?: unknown;
}

export type DAPMessage = DAPRequest | DAPResponse | DAPEvent;

/**
 * DAP transport over TCP
 * Handles the Content-Length framing protocol
 */
export class DAPTransport {
  private socket: net.Socket | null = null;
  /** Accumulated wire bytes. Decoded to string only at message boundaries so
   *  UTF-8 multi-byte characters split across TCP chunks stay intact. */
  private rawBuffer: Buffer = Buffer.alloc(0);
  private seqCounter = 1;
  private pendingRequests = new Map<number, {
    resolve: (response: DAPResponse) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private eventHandlers = new Map<string, Array<(event: DAPEvent) => void>>();
  /** Messages dropped because their JSON body failed to parse */
  private malformedMessageCount = 0;
  private connected = false;
  private host: string;
  private port: number;
  private timeout: number;
  private onDataBound: (chunk: Buffer) => void;

  constructor(host: string, port: number, timeout: number) {
    this.host = host;
    this.port = port;
    this.timeout = timeout;
    this.onDataBound = this.onData.bind(this);
  }

  /**
   * Connect to the DAP server
   */
  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    return new Promise((resolve, reject) => {
      const address = `${this.host}:${this.port}`;
      this.socket = new net.Socket();
      this.socket.setTimeout(this.timeout);

      let settled = false;

      const fail = (error: APIError) => {
        if (settled) {
          return;
        }
        settled = true;
        this.socket?.destroy();
        this.socket = null;
        reject(error);
      };

      const succeed = () => {
        if (settled || this.socket === null) {
          return;
        }
        settled = true;
        this.connected = true;
        this.socket.on("data", this.onDataBound);
        resolve();
      };

      this.socket.on("error", (err) => {
        fail(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.ConnectionFailed,
            `Failed to connect to DAP server at ${address}`,
            { host: this.host, port: this.port },
            err,
          ),
        );
      });

      this.socket.on("timeout", () => {
        fail(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.ConnectionTimeout,
            `Connection to DAP server at ${address} timed out`,
            { host: this.host, port: this.port, timeout: this.timeout },
          ),
        );
      });

      this.socket.on("close", () => {
        this.connected = false;
        this.socket = null;
        // Reject all pending requests
        for (const [, pending] of this.pendingRequests) {
          clearTimeout(pending.timer);
          pending.reject(
            new APIError(
              ErrorType.ConnectionError,
              ErrorCodes.ConnectionClosed,
              "Connection closed",
            ),
          );
        }
        this.pendingRequests.clear();
      });

      this.socket.connect(this.port, this.host, () => {
        if (this.socket === null) {
          fail(
            new APIError(
              ErrorType.ConnectionError,
              ErrorCodes.ConnectionClosed,
              "Socket not available after connect",
            ),
          );
          return;
        }
        succeed();
      });
    });
  }

  /**
   * Send a DAP request and wait for the response
   */
  async sendRequest(command: string, args?: unknown): Promise<DAPResponse> {
    if (!this.socket || !this.connected) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected to DAP server",
      );
    }

    const seq = this.seqCounter++;
    const socket = this.socket;
    const request: DAPRequest = {      seq,
      type: "request",
      command,
      arguments: args,
    };

    return new Promise<DAPResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(seq);
        reject(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.Timeout,
            `DAP request '${command}' timed out after ${this.timeout}ms`,
            { command, seq, timeout: this.timeout },
          ),
        );
      }, this.timeout);

      this.pendingRequests.set(seq, { resolve, reject, timer });

      try {
        const encoded = this.encodeMessage(request);
        socket.write(encoded, (err) => {          if (err) {
            this.pendingRequests.delete(seq);
            clearTimeout(timer);
            reject(
              new APIError(
                ErrorType.ConnectionError,
                ErrorCodes.ConnectionClosed,
                `Failed to send DAP request: ${err.message}`,
                { command, seq },
              ),
            );
          }
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(seq);
        reject(err);
      }
    });
  }

  /**
   * Register an event handler. Multiple handlers per event are supported and
   * run in registration order; registering the same handler reference twice
   * is a no-op.
   */
  onEvent(event: string, handler: (event: DAPEvent) => void): void {
    const handlers = this.eventHandlers.get(event);
    if (handlers) {
      if (!handlers.includes(handler)) {
        handlers.push(handler);
      }
      return;
    }
    this.eventHandlers.set(event, [handler]);
  }

  /**
   * Remove all handlers registered for an event
   */
  offEvent(event: string): void {
    this.eventHandlers.delete(event);
  }

  /**
   * Number of messages dropped due to JSON parse failures. A non-zero value
   * indicates wire-level corruption or a protocol mismatch worth reporting.
   */
  getMalformedMessageCount(): number {
    return this.malformedMessageCount;
  }

  /**
   * Check if transport is connected
   */
  isConnected(): boolean {
    return this.connected && this.socket !== null;
  }

  /**
   * Close the transport
   */
  async close(): Promise<void> {
    this.connected = false;
    this.rawBuffer = Buffer.alloc(0);
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.removeListener("data", this.onDataBound);
      return new Promise<void>((resolve) => {
        const timeoutId = setTimeout(() => {
          socket.destroy();
          resolve();
        }, 3000);
        socket.end(() => {
          clearTimeout(timeoutId);
          resolve();
        });
        socket.on("error", () => {
          clearTimeout(timeoutId);
          resolve();
        });
      });
    }
  }

  /**
   * Encode a DAP message into the wire format
   */
  private encodeMessage(message: DAPMessage): Buffer {
    const json = JSON.stringify(message);
    const header = `Content-Length: ${Buffer.byteLength(json, "utf-8")}\r\n\r\n`;
    return Buffer.concat([
      Buffer.from(header, "utf-8"),
      Buffer.from(json, "utf-8"),
    ]);
  }

  /**
   * Handle incoming data from the socket.
   *
   * Framing operates on raw bytes: `Content-Length` counts bytes, so the
   * buffer must be a Buffer. Decoding to string only happens at message
   * boundaries; decoding per chunk would corrupt UTF-8 multi-byte characters
   * split across TCP segments and desynchronize the byte/char length check.
   */
  private onData(chunk: Buffer): void {
    this.rawBuffer = this.rawBuffer.length === 0
      ? chunk
      : Buffer.concat([this.rawBuffer, chunk]);

    // Process all complete messages in the buffer
    while (true) {
      const headerEnd = this.rawBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        break; // Incomplete header, wait for more data
      }

      // Parse Content-Length header
      const header = this.rawBuffer.subarray(0, headerEnd).toString("utf-8");
      const contentLengthMatch = header.match(/Content-Length:\s*(\d+)/i);
      if (!contentLengthMatch) {
        // Malformed header, skip
        this.rawBuffer = this.rawBuffer.subarray(headerEnd + 4);
        continue;
      }

      const contentLengthStr = contentLengthMatch[1];
      if (!contentLengthStr) {
        // Malformed header, skip
        this.rawBuffer = this.rawBuffer.subarray(headerEnd + 4);
        continue;
      }

      const contentLength = parseInt(contentLengthStr, 10);
      const bodyStart = headerEnd + 4;

      if (this.rawBuffer.length < bodyStart + contentLength) {
        break; // Incomplete body, wait for more data
      }

      const body = this.rawBuffer
        .subarray(bodyStart, bodyStart + contentLength)
        .toString("utf-8");
      this.rawBuffer = this.rawBuffer.subarray(bodyStart + contentLength);

      try {
        const message = JSON.parse(body) as DAPMessage;
        this.dispatchMessage(message);
      } catch {
        // Malformed JSON body: drop the message but keep a diagnostic count
        // so corruption is observable instead of silently invisible.
        this.malformedMessageCount++;
      }
    }
  }

  /**
   * Dispatch a parsed DAP message to the appropriate handler
   */
  private dispatchMessage(message: DAPMessage): void {
    if (message.type === "response") {
      const response = message as DAPResponse;
      const pending = this.pendingRequests.get(response.request_seq);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(response.request_seq);
        if (response.success) {
          pending.resolve(response);
        } else {
          pending.reject(
            new APIError(
              ErrorType.CommandError,
              ErrorCodes.ProtocolError,
              response.message || `DAP command '${response.command}' failed`,
              { command: response.command, request_seq: response.request_seq },
            ),
          );
        }
      }
    } else if (message.type === "event") {
      const event = message as DAPEvent;
      const handlers = this.eventHandlers.get(event.event);
      if (handlers) {
        for (const handler of handlers) {
          handler(event);
        }
      }
      // Also dispatch to catch-all '*'
      const catchAllHandlers = this.eventHandlers.get("*");
      if (catchAllHandlers) {
        for (const handler of catchAllHandlers) {
          handler(event);
        }
      }
    }
    // Ignore requests (server-to-client requests are rare in DAP)
  }
}