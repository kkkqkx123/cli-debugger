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
export const MAX_FRAME_SIZE = 32 * 1024 * 1024;

// ─── Frame Encoding ──────────────────────────────────────────────────────────

/**
 * Encode a payload as a length-prefixed JSON frame.
 * Format: 4-byte big-endian payload length + UTF-8 JSON payload.
 * @param payload - Any JSON-serializable object
 * @returns The complete frame buffer
 */
export function frameEncode(payload: object): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  if (body.length > MAX_FRAME_SIZE) {
    throw new Error(`IPC frame exceeds maximum size: ${body.length} bytes`);
  }
  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Estimate whether a payload would exceed the frame limit without full encoding */
export function exceedsFrameLimit(payload: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [payload];
  let size = 0;
  const account = (bytes: number): boolean => {
    size += bytes;
    return size > MAX_FRAME_SIZE;
  };
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || current === undefined) {
      if (account(4)) return true;
      continue;
    }
    const kind = typeof current;
    if (kind === "string") {
      if (account(Buffer.byteLength(current as string, "utf8") + 2)) return true;
      continue;
    }
    if (kind === "number" || kind === "boolean") {
      if (account(24)) return true;
      continue;
    }
    if (kind !== "object") continue;
    const obj = current as Record<string, unknown>;
    if (seen.has(obj)) continue;
    seen.add(obj);
    if (obj instanceof Date) {
      if (account(30)) return true;
      continue;
    }
    if (Array.isArray(obj)) {
      if (account(2)) return true;
      for (let i = obj.length - 1; i >= 0; i--) stack.push(obj[i]);
      continue;
    }
    if (account(2)) return true;
    for (const [key, entry] of Object.entries(obj)) {
      if (account(Buffer.byteLength(key, "utf8") + 4)) return true;
      stack.push(entry);
    }
  }
  return false;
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
const ENV_PROJECT = "CLI_DEBUGGER_PROJECT";

/**
 * Default directory for daemon sockets.
 * Prefers the user-private XDG runtime directory; otherwise creates a
 * per-user directory under the system temp directory.
 */
export function defaultSocketDir(): string {
  const xdg = process.env["XDG_RUNTIME_DIR"];
  if (xdg && xdg.length > 0) return xdg;
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const dir = path.join(os.tmpdir(), `cli-debugger-${uid}`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } catch {
    // If the directory cannot be secured, fall back to the temp dir.
    return os.tmpdir();
  }
  return dir;
}

/**
 * Resolve the IPC endpoint path.
 *
 * - Empty input falls back to `CLI_DEBUGGER_SOCK` or the platform default.
 * - A bare name (no path separators) is expanded into the default socket
 *   directory (see defaultSocketDir, or the pipe namespace on Windows).
 * - Named pipe paths (`\\.\pipe\...`) are returned as-is; other Windows paths
 *   are slugified into a named pipe name.
 *
 * @param raw - User-provided socket path or name (optional)
 * @returns The resolved socket path
 */
export function resolveSocketPath(raw?: string): string {
  const isWindows = os.platform() === "win32";

  if (raw && raw.length > 0) {
    if (raw.startsWith(WINDOWS_PIPE_PREFIX)) return raw;
    if (isWindows) {
      // Windows IPC endpoints are named pipes. Bare names map directly;
      // filesystem-looking paths are slugified into a stable pipe name.
      const trimmed = raw.replace(/[\\/]+$/, "");
      if (!trimmed.includes("\\") && !trimmed.includes("/")) {
        return `${WINDOWS_PIPE_PREFIX}${trimmed}`;
      }
      const slug = trimmed
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "");
      return `${WINDOWS_PIPE_PREFIX}${slug || DEFAULT_SOCKET_NAME}`;
    }
    if (!raw.includes("/") && !raw.includes("\\")) {
      return path.join(defaultSocketDir(), raw);
    }
    return raw;
  }

  const envPath = process.env[ENV_SOCKET_PATH];
  if (envPath && envPath.length > 0) return envPath;

  const envProject = process.env[ENV_PROJECT];
  if (envProject && envProject.length > 0) {
    try {
      return resolveProjectSocketPath(envProject);
    } catch {
      // Invalid project names fall back to the default endpoint.
    }
  }

  if (isWindows) return `${WINDOWS_PIPE_PREFIX}cli-debugger-daemon`;
  return path.join(defaultSocketDir(), DEFAULT_SOCKET_NAME);
}

/**
 * Derive a project-scoped daemon endpoint.
 * @param project - Project name used to isolate daemons
 * @returns Resolved socket path
 */
export function resolveProjectSocketPath(project: string): string {
  const slug = project
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) {
    throw new Error("Project name must contain at least one letter or digit");
  }
  if (os.platform() === "win32") {
    return `${WINDOWS_PIPE_PREFIX}cli-debugger-${slug}`;
  }
  return path.join(defaultSocketDir(), `cli-debugger-${slug}.sock`);
}

/**
 * Token file name for a Windows named pipe endpoint. The pipe name is
 * slugified into the file name, so distinct pipes get distinct token files
 * and multiple daemons do not overwrite each other's token. The default
 * daemon pipe keeps its historical file name.
 * @param pipeName - Pipe name without the `\\.\pipe\` prefix
 */
export function pipeTokenFileName(pipeName: string): string {
  const trimmed = pipeName.replace(/[\\/]+$/, "");
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "cli-debugger-daemon"}.token`;
}

/**
 * Resolve the authentication token file next to the daemon endpoint.
 * Named pipes have no filesystem path, so the default socket directory is used.
 * @param socketPath - Resolved or user-provided socket path
 */
export function resolveTokenPath(socketPath: string): string {
  const resolved = resolveSocketPath(socketPath);
  if (os.platform() === "win32" && resolved.startsWith(WINDOWS_PIPE_PREFIX)) {
    const pipeName = resolved.slice(WINDOWS_PIPE_PREFIX.length);
    return path.join(defaultSocketDir(), pipeTokenFileName(pipeName));
  }
  return `${resolved}.token`;
}

// ─── Connection Abstraction ──────────────────────────────────────────────────

/** A single IPC connection (client or server side) */
export interface IpcConnection {
  /** Send a JSON-serializable message */
  send(msg: object): void;
  /** Register a callback for decoded incoming messages */
  onData(cb: (msg: object) => void): void;
  /** Register a callback invoked when the connection closes */
  onClose(cb: () => void): void;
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
  const closeHandlers: Array<() => void> = [];

  socket.setNoDelay(true);

  socket.on("data", (chunk: Buffer) => {
    let messages: object[];
    try {
      messages = decode(chunk);
    } catch {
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

  const notifyClose = (): void => {
    for (const cb of closeHandlers) {
      try {
        cb();
      } catch {
        // Listener errors must not break the close path
      }
    }
  };
  socket.on("close", notifyClose);
  socket.on("error", notifyClose);

  return {
    send(msg: object): void {
      if (socket.destroyed || !socket.writable) return;
      socket.write(frameEncode(msg));
    },
    onData(cb: (msg: object) => void): void {
      handlers.push(cb);
    },
    onClose(cb: () => void): void {
      closeHandlers.push(cb);
    },
    close(): void {
      socket.end();
      socket.destroy();
    },
  };
}

// ─── Occupancy Probe ─────────────────────────────────────────────────────────

/**
 * Probe whether an IPC endpoint currently has a live listener.
 * Resolves true only when a connection is established.
 */
function probeSocketActive(path: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (active: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      clearTimeout(timer);
      resolve(active);
    };
    const socket = net.connect(path);
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

// ─── Server / Client ─────────────────────────────────────────────────────────

/**
 * Create an IPC server listening on the given path.
 * On POSIX, a stale socket file at the same path is removed first;
 * an endpoint with a live listener is rejected instead of being unlinked.
 * @param path - Socket path (see resolveSocketPath)
 * @param onConnection - Called for each accepted connection
 * @returns The server handle once listening
 */
export async function createIpcServer(
  path: string,
  onConnection: (conn: IpcConnection) => void,
): Promise<IpcServerHandle> {
  if (os.platform() !== "win32" && fs.existsSync(path)) {
    const stat = fs.lstatSync(path);
    if (!stat.isSocket()) {
      throw new Error(`IPC endpoint ${path} exists but is not a socket`);
    }
    const active = await probeSocketActive(path);
    if (active) {
      throw new Error(`IPC endpoint ${path} is already in use`);
    }
    try {
      fs.unlinkSync(path);
    } catch {
      // Stale entry vanished — safe to proceed
    }
  }

  return new Promise((resolve, reject) => {
    const connections = new Set<IpcConnection>();
    const server = net.createServer((socket) => {
      const conn = wrapSocket(socket);
      connections.add(conn);
      socket.on("close", () => connections.delete(conn));
      socket.on("error", () => connections.delete(conn));
      onConnection(conn);
    });

    server.once("error", (err) => {
      reject(new Error(`Failed to start IPC server on ${path}: ${err.message}`));
    });

    server.listen(path, () => {
      if (os.platform() !== "win32") {
        try {
          fs.chmodSync(path, 0o600);
        } catch {
          // Best effort; the parent directory may already be private.
        }
      }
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
