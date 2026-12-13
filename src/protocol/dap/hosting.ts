/**
 * DAP adapter hosting
 *
 * Experimental protocol clients (dotnet, ruby, php) historically required
 * the debug adapter to be started externally. Hosting lets the client own
 * the adapter lifecycle: spawn it with command/args/env, wait for the
 * listening port ({port} tokens in the command line are replaced) and
 * stop it when the debug session closes.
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
  /** Extra environment variables for the adapter process */
  env?: Record<string, string>;
  /** Milliseconds to wait for the port (default 10000) */
  waitFor?: number;
}

/** Handle for a hosted adapter process */
export interface HostedAdapterHandle {
  child: ChildProcess;
  port: number;
  /** Terminate the adapter (SIGTERM then SIGKILL) */
  stop(): Promise<void>;
}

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
            .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        )
      : undefined;
  return {
    command: command.map((entry) => String(entry)),
    port,
    ...(env === undefined ? {} : { env }),
    waitFor:
      typeof record["waitFor"] === "number" && record["waitFor"] > 0
        ? record["waitFor"]
        : 10000,
  };
}

/** Probe whether a TCP port accepts connections */
function probePort(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    socket.setTimeout(500);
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

/** Substitute {port} tokens in the adapter command line */
function resolveCommand(command: string[], port: number): string[] {
  return command.map((entry) => entry.replaceAll("{port}", String(port)));
}

/** Spawn the adapter and wait for its listening port */
export async function startHostedAdapter(
  hosting: DAPAdapterHostingConfig,
  options: { host?: string; adapterName?: string } = {},
): Promise<HostedAdapterHandle> {
  const adapterName = options.adapterName ?? "dap";
  const command = resolveCommand(hosting.command, hosting.port);
  const child = spawn(command[0] ?? "", command.slice(1), {
    env: { ...process.env, ...(hosting.env ?? {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderrTail: string[] = [];
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail.push(chunk.toString("utf8"));
    if (stderrTail.length > 10) {
      stderrTail.shift();
    }
  });

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.killed) {
      return;
    }
    child.kill("SIGTERM");
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
      sleep(500).then(() => false),
    ]);
    if (!exited) {
      child.kill("SIGKILL");
      await Promise.race([
        new Promise<void>((resolve) => child.once("exit", () => resolve())),
        sleep(500),
      ]);
    }
  };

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

  const deadline = Date.now() + (hosting.waitFor ?? 10000);
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      // Deliberately not stopped via stop(): the process is already gone.
      void child.removeAllListeners();
      throw fail(
        `Hosted adapter '${adapterName}' exited early with code ${child.exitCode}`,
      );
    }
    if (await probePort(hosting.port, options.host ?? "127.0.0.1")) {
      return { child, port: hosting.port, stop };
    }
    await sleep(100);
  }
  await stop();
  throw fail(
    `Hosted adapter '${adapterName}' did not open port ${hosting.port} within ${hosting.waitFor ?? 10000}ms`,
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
