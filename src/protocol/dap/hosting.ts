/**
 * DAP adapter hosting
 *
 * Protocol clients (dotnet, ruby, php) attach to a DAP adapter over TCP.
 * Hosting lets the client own the adapter lifecycle: spawn it with
 * command/args/env, wait for the listening port ({port} tokens in the
 * command line and env values are replaced) and stop it when the debug
 * session closes. An exit callback lets the session layer react when the
 * adapter dies mid-session.
 */

import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import type { DebugConfig } from "../../types/config.js";

/** Configuration for a locally hosted (spawned) debug adapter */
export interface DAPAdapterHostingConfig {
  /** Adapter launch command; `{port}` tokens become the listening port */
  command: string[];
  /** Port the adapter listens on (defaults to config.port) */
  port: number;
  /**
   * Extra environment variables for the adapter process. String values are
   * passed through; numbers and booleans are stringified so an adapter
   * option like `PORT: 4711` is not silently dropped. `{port}` tokens in
   * values are replaced with the listening port.
   */
  env?: Record<string, string>;
  /** Milliseconds to wait for the port (default 10000) */
  waitFor?: number;
  /** Per-attempt TCP probe timeout in milliseconds (default 500) */
  probeTimeoutMs?: number;
  /** Port polling interval in milliseconds (default 100) */
  pollIntervalMs?: number;
  /**
   * Verify the port speaks DAP (a minimal initialize handshake) before
   * considering the adapter ready, so a port bound by an unrelated process
   * is not mistaken for a ready adapter. Opt-in (default false): the probe
   * connection is destroyed after the reply, which some single-connection
   * adapters may treat as a client disconnect.
   */
  verifyHandshake?: boolean;
  /**
   * TCP-probe the port before declaring the adapter ready (default true).
   * Set to false for single-connection adapters (e.g. netcoredbg
   * `--server`): the probe connection itself would consume the adapter's
   * only connection slot, so readiness is instead established by the
   * client's transport connection (retried until waitFor).
   */
  probe?: boolean;
}

/** Callback invoked when the hosted adapter process exits */
export type HostedAdapterExitHandler = (
  code: number | null,
  signal: string | null,
) => void;

/** Handle for a hosted adapter process */
export interface HostedAdapterHandle {
  child: ChildProcess;
  port: number;
  /** Register a callback fired when the adapter process exits */
  onExit(handler: HostedAdapterExitHandler): void;
  /** Terminate the adapter (SIGTERM then SIGKILL) */
  stop(): Promise<void>;
}

/** Grace period before escalating SIGTERM to SIGKILL */
const TERM_GRACE_MS = 1000;
/** Final wait after SIGKILL before giving up (best-effort shutdown) */
const KILL_GRACE_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Read the `adapterHosting` extension field from a passthrough debug
 * config. Returns undefined when the field is absent.
 */
export function hostingFromDebugConfig(
  config: DebugConfig,
): DAPAdapterHostingConfig | undefined {
  const raw = config["adapterHosting"];
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      "adapterHosting must be an object with a command array",
      { adapterHosting: String(raw) },
    );
  }
  const record = raw as Record<string, unknown>;
  const command = record["command"];
  if (!Array.isArray(command) || command.length === 0 || command.some((entry) => typeof entry !== "string")) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      "adapterHosting.command must be a non-empty string array",
      { adapterHosting: raw },
    );
  }
  const port = typeof record["port"] === "number" && record["port"] > 0 ? record["port"] : config.port;
  const envRecord = record["env"];
  const env =
    typeof envRecord === "object" && envRecord !== null && !Array.isArray(envRecord)
      ? Object.fromEntries(
          Object.entries(envRecord as Record<string, unknown>)
            .filter(
              (entry): entry is [string, string | number | boolean] =>
                typeof entry[1] === "string" ||
                typeof entry[1] === "number" ||
                typeof entry[1] === "boolean",
            )
            .map(([key, value]) => [key, String(value)]),
        )
      : undefined;
  const probeTimeoutMs =
    typeof record["probeTimeoutMs"] === "number" && record["probeTimeoutMs"] > 0
      ? record["probeTimeoutMs"]
      : undefined;
  const pollIntervalMs =
    typeof record["pollIntervalMs"] === "number" && record["pollIntervalMs"] > 0
      ? record["pollIntervalMs"]
      : undefined;
  const verifyHandshake = record["verifyHandshake"] === true;
  const probe = record["probe"] !== false;
  return {
    command: command.map((entry) => String(entry)),
    port,
    ...(env === undefined ? {} : { env }),
    waitFor:
      typeof record["waitFor"] === "number" && record["waitFor"] > 0
        ? record["waitFor"]
        : 10000,
    ...(probeTimeoutMs === undefined ? {} : { probeTimeoutMs }),
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
    ...(verifyHandshake ? { verifyHandshake: true } : {}),
    ...(probe ? {} : { probe: false }),
  };
}

/** Probe whether a TCP port accepts connections */
function probePort(port: number, host: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/**
 * Verify that the port speaks DAP by sending a minimal initialize request
 * and waiting for any Content-Length framed reply. This distinguishes a
 * real adapter from an unrelated process that merely bound the port.
 *
 * Note: the probe connection is destroyed after the reply, which some
 * single-connection adapters may treat as a client disconnect; therefore
 * the check is opt-in (verifyHandshake, default false).
 */
function verifyDapHandshake(port: number, host: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (result: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    socket.on("connect", () => {
      const init = JSON.stringify({
        seq: 1,
        type: "request",
        command: "initialize",
        arguments: {
          clientID: "cli-debugger-hosting-probe",
          clientName: "CLI Debugger hosting probe",
          adapterID: "probe",
          locale: "en",
          linesStartAt1: true,
          columnsStartAt1: true,
          pathFormat: "path",
        },
      });
      socket.write(`Content-Length: ${Buffer.byteLength(init)}\r\n\r\n${init}`);
    });
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      // Any framed DAP message proves the port speaks DAP.
      if (buffer.indexOf("\r\n\r\n") >= 0) {
        finish(true);
      }
    });
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
  });
}

/** Substitute {port} tokens in the adapter command line and env values */
function resolveTokens(value: string, port: number): string {
  return value.replaceAll("{port}", String(port));
}

/** Spawn the adapter and wait for its listening port */
export async function startHostedAdapter(
  hosting: DAPAdapterHostingConfig,
  options: { host?: string; adapterName?: string } = {},
): Promise<HostedAdapterHandle> {
  const adapterName = options.adapterName ?? "dap";
  const port = hosting.port;
  const command = hosting.command.map((entry) => resolveTokens(entry, port));
  const child = spawn(command[0] ?? "", command.slice(1), {
    env: {
      ...process.env,
      ...Object.fromEntries(
        Object.entries(hosting.env ?? {}).map(([key, value]) => [
          key,
          resolveTokens(value, port),
        ]),
      ),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Drain stdout so a chatty adapter cannot fill the pipe buffer and
  // block writing to its own stdout; the data itself is discarded.
  child.stdout?.on("data", () => undefined);

  // Spawn failures (e.g. ENOENT) surface here instead of as an
  // uncaughtException; the polling loop converts them into a
  // ConnectionError carrying the real cause.
  const spawnState: { failure: Error | null } = { failure: null };
  child.on("error", (err: Error) => {
    spawnState.failure = err;
  });

  // Notify exit handlers when the adapter process dies. Handlers are
  // one-shot: the adapter can only exit once.
  const exitHandlers: HostedAdapterExitHandler[] = [];
  child.on("exit", (code: number | null, signal: string | null) => {
    for (const handler of exitHandlers.splice(0)) {
      try {
        handler(code, signal);
      } catch {
        // A handler failure must not break shutdown bookkeeping.
      }
    }
  });

  const handle: HostedAdapterHandle = {
    child,
    port,
    onExit(handler: HostedAdapterExitHandler): void {
      exitHandlers.push(handler);
    },
    stop: async (): Promise<void> => {
      if (child.exitCode !== null || child.signalCode !== null || child.killed) {
        return;
      }
      child.kill("SIGTERM");
      const exited = await Promise.race([
        new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
        sleep(TERM_GRACE_MS).then(() => false),
      ]);
      if (!exited) {
        child.kill("SIGKILL");
        await Promise.race([
          new Promise<void>((resolve) => child.once("exit", () => resolve())),
          sleep(KILL_GRACE_MS),
        ]);
        // Best-effort boundary: a process surviving SIGKILL plus the
        // grace window is left to the OS; shutdown must not hang.
      }
    },
  };

  // Keep a small tail of stderr for error context (adapter startup
  // failures usually explain themselves on stderr).
  const stderrTail: string[] = [];
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail.push(chunk.toString("utf8"));
    if (stderrTail.length > 10) {
      stderrTail.shift();
    }
  });

  const fail = (message: string): APIError =>
    new APIError(
      ErrorType.ConnectionError,
      ErrorCodes.ConnectionFailed,
      message,
      {
        adapter: adapterName,
        ...(stderrTail.length > 0
          ? { stderr: stderrTail.join("").trim().split("\n").slice(-3).join("\n") }
          : {}),
      },
    );

  const probeTimeoutMs = hosting.probeTimeoutMs ?? 500;
  const pollIntervalMs = hosting.pollIntervalMs ?? 100;
  const waitFor = hosting.waitFor ?? 10000;
  const startedAt = Date.now();
  const deadline = startedAt + waitFor;
  while (Date.now() < deadline) {
    if (spawnState.failure !== null) {
      void child.removeAllListeners();
      throw fail(
        `Hosted adapter '${adapterName}' failed to spawn: ${spawnState.failure.message}`,
      );
    }
    if (child.exitCode !== null) {
      // Deliberately not stopped via stop(): the process is already gone.
      void child.removeAllListeners();
      throw fail(
        `Hosted adapter '${adapterName}' exited early with code ${child.exitCode}`,
      );
    }
    if (hosting.probe === false) {
      // Single-connection adapter: the probe connection would consume the
      // adapter's only slot. Consider the process ready once it has stayed
      // alive past one poll interval; the client's transport connection
      // (retried until waitFor) establishes actual port readiness.
      if (Date.now() - startedAt >= pollIntervalMs) {
        return handle;
      }
    } else if (await probePort(port, options.host ?? "127.0.0.1", probeTimeoutMs)) {
      // An unrelated process may have bound the port; when requested,
      // confirm the endpoint actually speaks DAP before declaring ready.
      if (!hosting.verifyHandshake || (await verifyDapHandshake(port, options.host ?? "127.0.0.1", probeTimeoutMs))) {
        return handle;
      }
    }
    await sleep(pollIntervalMs);
  }
  if (spawnState.failure !== null) {
    void child.removeAllListeners();
    throw fail(
      `Hosted adapter '${adapterName}' failed to spawn: ${spawnState.failure.message}`,
    );
  }
  await handle.stop();
  throw fail(
    `Hosted adapter '${adapterName}' did not open port ${port} within ${waitFor}ms`,
  );
}

/** Stop a hosted adapter, ignoring shutdown errors */
export async function stopHostedAdapter(handle: HostedAdapterHandle | null): Promise<void> {
  if (handle === null) {
    return;
  }
  try {
    await handle.stop();
  } catch {
    // Adapter may already be gone; shutdown is best effort.
  }
}
