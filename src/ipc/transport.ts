/**
 * IPC Transport
 *
 * Length-prefixed JSON framing over platform IPC primitives:
 * Unix domain sockets (POSIX) and named pipes (Windows).
 * Uses `node:net` for a unified cross-platform implementation.
 */

import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

/** Header size for length-prefixed frames (bytes) */
const HEADER_SIZE = 4;

/** Maximum accepted frame payload size (32 MB) */
const MAX_FRAME_SIZE = 32 * 1024 * 1024;

// ─── Frame Encoding ──────────────────────────────────────────────────────────

/**
 * Encode a payload as a length-prefixed JSON frame.
 * Format: 4-byte big-endian payload length + UTF-8 JSON payload.
 * @param payload - Any JSON-serializable object
 * @returns The complete frame buffer
 */
export function frameEncode(payload: object): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/**
 * Create a stateful streaming decoder that converts socket chunks
 * into decoded JSON payloads. Handles frames split across chunks
 * and multiple frames within a single chunk.
 * @returns A decoder function; feed each received chunk into it
 */
export function frameDecoder(): (chunk: Buffer) => object[] {
  let buffer = Buffer.alloc(0);

  return (chunk: Buffer): object[] => {
    buffer = Buffer.concat([buffer, chunk]);
    const messages: object[] = [];

    while (buffer.length >= HEADER_SIZE) {
      const length = buffer.readUInt32BE(0);
      if (length > MAX_FRAME_SIZE) {
        buffer = Buffer.alloc(0);
        throw new Error(`IPC frame exceeds maximum size: ${length} bytes`);
      }
      if (buffer.length < HEADER_SIZE + length) break;

      const body = buffer.subarray(HEADER_SIZE, HEADER_SIZE + length);
      buffer = buffer.subarray(HEADER_SIZE + length);
      messages.push(JSON.parse(body.toString("utf8")));
    }

    return messages;
  };
}

// ─── Socket Path Resolution ──────────────────────────────────────────────────

const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\";
const DEFAULT_SOCKET_NAME = "cli-debugger-daemon.sock";
const ENV_SOCKET_PATH = "CLI_DEBUGGER_SOCK";

/**
 * Resolve the IPC endpoint path.
 *
 * - Empty input falls back to `CLI_DEBUGGER_SOCK` or the platform default.
 * - A bare name (no path separators) is expanded into the default socket
 *   directory (`os.tmpdir()` on POSIX, the pipe namespace on Windows).
 * - Named pipe paths (`\\.\pipe\...`) and absolute paths are returned as-is.
 *
 * @param raw - User-provided socket path or name (optional)
 * @returns The resolved socket path
 */
export function resolveSocketPath(raw?: string): string {
  const isWindows = os.platform() === "win32";

  if (raw && raw.length > 0) {
    if (raw.startsWith(WINDOWS_PIPE_PREFIX)) return raw;
    if (isWindows) return `${WINDOWS_PIPE_PREFIX}${raw.replace(/[\\/]+$/, "")}`;
    if (!raw.includes("/") && !raw.includes("\\")) {
      return path.join(os.tmpdir(), raw);
    }
    return raw;
  }

  const envPath = process.env[ENV_SOCKET_PATH];
  if (envPath && envPath.length > 0) return envPath;

  if (isWindows) return `${WINDOWS_PIPE_PREFIX}cli-debugger-daemon`;
  return path.join(os.tmpdir(), DEFAULT_SOCKET_NAME);
}

// ─── Connection Abstraction ──────────────────────────────────────────────────

/** A single IPC connection (client or server side) */
export interface IpcConnection {
  /** Send a JSON-serializable message */
  send(msg: object): void;
  /** Register a callback for decoded incoming messages */
  onData(cb: (msg: object) => void): void;
  /** Close the connection */
  close(): void;
}

/** Handle for a running IPC server */
export interface IpcServerHandle {
  /** The resolved endpoint path */
  path: string;
  /** Currently connected clients (excluding closed ones) */
  connections(): IpcConnection[];
  /** Stop listening and close all connections */
  close(): Promise<void>;
}

function wrapSocket(socket: net.Socket): IpcConnection {
  const decode = frameDecoder();
  const handlers: Array<(msg: object) => void> = [];

  socket.setNoDelay(true);

  socket.on("data", (chunk: Buffer) => {
    let messages: object[];
    try {
      messages = decode(chunk);
    } catch (err) {
      socket.destroy();
      return;
    }
    for (const msg of messages) {
      for (const cb of handlers) {
        try {
          cb(msg);
        } catch {
          // Handler errors must not break the connection loop
        }
      }
    }
  });

  return {
    send(msg: object): void {
      if (socket.destroyed || !socket.writable) return;
      socket.write(frameEncode(msg));
    },
    onData(cb: (msg: object) => void): void {
      handlers.push(cb);
    },
    close(): void {
      socket.end();
      socket.destroy();
    },
  };
}

// ─── Server / Client ─────────────────────────────────────────────────────────

/**
 * Create an IPC server listening on the given path.
 * On POSIX, a stale socket file at the same path is removed first.
 * @param path - Socket path (see resolveSocketPath)
 * @param onConnection - Called for each accepted connection
 * @returns The server handle once listening
 */
export function createIpcServer(
  path: string,
  onConnection: (conn: IpcConnection) => void,
): Promise<IpcServerHandle> {
  return new Promise((resolve, reject) => {
    const connections = new Set<IpcConnection>();
    const server = net.createServer((socket) => {
      const conn = wrapSocket(socket);
      connections.add(conn);
      socket.on("close", () => connections.delete(conn));
      socket.on("error", () => connections.delete(conn));
      onConnection(conn);
    });

    if (os.platform() !== "win32") {
      try {
        fs.unlinkSync(path);
      } catch {
        // Path absent — safe to proceed
      }
    }

    server.once("error", (err) => {
      reject(new Error(`Failed to start IPC server on ${path}: ${err.message}`));
    });

    server.listen(path, () => {
      const handle: IpcServerHandle = {
        path,
        connections: () => Array.from(connections),
        close: () =>
          new Promise<void>((resolveClose) => {
            for (const conn of connections) {
              conn.close();
            }
            connections.clear();
            server.close(() => {
              if (os.platform() !== "win32") {
                try {
                  fs.unlinkSync(path);
                } catch {
                  // Already removed
                }
              }
              resolveClose();
            });
          }),
      };
      resolve(handle);
    });
  });
}

/**
 * Connect to an IPC server at the given path.
 * @param path - Socket path (see resolveSocketPath)
 * @returns A connected client-side IpcConnection
 */
export function createIpcConnection(path: string): Promise<IpcConnection> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(path);
    socket.once("connect", () => resolve(wrapSocket(socket)));
    socket.once("error", (err) => {
      socket.destroy();
      reject(new Error(`Failed to connect to IPC server at ${path}: ${err.message}`));
    });
  });
}
