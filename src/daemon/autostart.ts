/**
 * Daemon auto-start helpers
 *
 * Shared by the CLI and SDK to spawn the standalone daemon process and wait
 * for its IPC endpoint (including the authentication token file).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveSocketPath } from "../ipc/index.js";
import { DaemonClient } from "./client.js";
import { DaemonError } from "./client.js";

/** Options for spawning a daemon process */
export interface SpawnDaemonOptions {
  idleTimeoutMs?: number;
  /** Log file path; defaults to the XDG state directory */
  logPath?: string;
  /** Maximum time to wait for the endpoint to become ready */
  waitTimeoutMs?: number;
  /** Start the daemon without token authentication (intended for tests) */
  noAuth?: boolean;
}

/** Result of a daemon spawn */
export interface DaemonStartResult {
  pid?: number;
  logPath: string;
  socketPath: string;
}

const READY_RETRY_COUNT = 25;
const READY_RETRY_DELAY_MS = 200;

/**
 * Resolve the default daemon log path and ensure its directory is private.
 */
export function resolveDaemonLogPath(): string {
  const stateHome =
    process.env["XDG_STATE_HOME"] ?? path.join(os.homedir(), ".local", "state");
  const dir = path.join(stateHome, "cli-debugger");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, "daemon.log");
}

/**
 * Spawn a detached standalone daemon and wait until it answers a ping.
 * @param socketPath - Endpoint path (defaults to resolveSocketPath())
 * @param options - Spawn options
 */
export async function spawnDaemon(
  socketPath?: string,
  options: SpawnDaemonOptions = {},
): Promise<DaemonStartResult> {
  const resolvedSocket = resolveSocketPath(socketPath);
  const standalonePath = fileURLToPath(new URL("./standalone.js", import.meta.url));
  const daemonArgs = [standalonePath, "--socket", resolvedSocket];
  if (options.idleTimeoutMs && options.idleTimeoutMs > 0) {
    daemonArgs.push("--idle-timeout", String(options.idleTimeoutMs));
  }
  if (options.noAuth) {
    daemonArgs.push("--no-auth");
  }

  const logPath = options.logPath ?? resolveDaemonLogPath();
  let logFd: number | null = null;
  try {
    logFd = fs.openSync(logPath, "a", 0o600);
  } catch {
    // Logging is best-effort; fall back to discarding child output.
  }

  const child = spawn(process.execPath, daemonArgs, {
    detached: true,
    stdio: logFd === null ? "ignore" : ["ignore", logFd, logFd],
  });
  if (logFd !== null) fs.closeSync(logFd);
  child.unref();

  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  const waitTimeoutMs = options.waitTimeoutMs ?? READY_RETRY_COUNT * READY_RETRY_DELAY_MS;
  const deadline = Date.now() + waitTimeoutMs;
  let lastError: Error | undefined;
  while (Date.now() < deadline) {
    await delay(READY_RETRY_DELAY_MS);
    try {
      const probe = await DaemonClient.connect(resolvedSocket, 1000);
      const pong = (await probe.ping()) as { pid: number };
      probe.close();
      return { pid: pong.pid, logPath, socketPath: resolvedSocket };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (err instanceof DaemonError && err.code === "protocol_mismatch") {
        throw err;
      }
    }
  }

  throw new Error(
    `Daemon failed to become ready at ${resolvedSocket}${
      exited ? " (process exited)" : ""
    }. See ${logPath}${lastError ? `: ${lastError.message}` : ""}`,
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}