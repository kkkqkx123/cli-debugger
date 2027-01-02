/**
 * Managed target launch
 *
 * Builds launch specs for protocols that can start their own target or
 * adapter, spawns them as daemon-owned children and waits for the debug
 * endpoint to accept connections. LLDB keeps its internal bridge launch.
 *
 * This module is the public entry of the daemon launch subsystem: the
 * command builders (launch-spec) and the ManagedTarget process wrapper
 * (managed-target) are re-exported here so existing importers of
 * `daemon/launch.js` keep working after the split.
 */

import net from "node:net";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { DebugConfig } from "../types/config.js";
import type { TargetController } from "./backend.js";
import { resolveCdpPort } from "../protocol/js-debug/adapter.js";
import { LaunchError, type LaunchSpec } from "./launch-types.js";
import { buildLaunchSpec, stringOption } from "./launch-spec.js";
import { ManagedTarget, managedTargetFromSpec } from "./managed-target.js";
import { delay } from "./launch-util.js";

function canConnect(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(timeoutMs, () => done(false));
  });
}

/**
 * Wait until the debug endpoint accepts a TCP connection.
 * @param host - Configured host
 * @param port - Configured port
 * @param timeoutMs - Maximum wait
 * @param target - Managed target for early-exit diagnostics
 */
export async function waitForPort(
  host: string,
  port: number,
  timeoutMs: number,
  target: ManagedTarget,
): Promise<void> {
  const connectHost =
    host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
  const deadline = Date.now() + Math.max(1000, timeoutMs);
  while (Date.now() < deadline) {
    if (target.exited) {
      const detail = target.error?.message ?? target.stderrTail;
      throw new LaunchError(
        "target_exited",
        `Target exited before opening ${connectHost}:${port}${detail ? `: ${detail}` : ""}`,
      );
    }
    if (await canConnect(connectHost, port, 300)) return;
    await delay(100);
  }
  throw new LaunchError(
    "launch_timeout",
    `Target did not open ${connectHost}:${port} within ${Math.round(timeoutMs / 1000)}s${
      target.stderrTail ? `: ${target.stderrTail}` : ""
    }`,
  );
}

/** Probe whether a command exits successfully (used for adapter prechecks) */
function canRun(command: string[], timeoutMs = 15000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child: ChildProcess;
    const executable = command[0];
    if (executable === undefined) {
      resolve(false);
      return;
    }
    try {
      child = spawn(executable, command.slice(1), { stdio: "ignore" });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
      finish(false);
    }, timeoutMs);
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
}

/**
 * Verify that protocol-specific adapter prerequisites are installed before
 * spawning anything. Gives users a clear error instead of a launch timeout.
 * @param config - Session configuration
 * @throws LaunchError when the required adapter is missing
 */
async function checkAdapterAvailability(config: DebugConfig): Promise<void> {
  if (config.protocol === "py-debug" || config.protocol === "debugpy") {
    const pythonPath = stringOption(config, "pythonPath") ?? "python3";
    const ok = await canRun([pythonPath, "-m", "debugpy", "--version"]);
    if (!ok) {
      throw new LaunchError(
        "adapter_missing",
        "debugpy is not available. Install it with: pip install debugpy (or set pythonPath to an interpreter that has it)",
      );
    }
  }
}

/**
 * Launch and wait for the debug endpoint when the session is launchable.
 * js-debug attaches directly to the target's CDP inspector endpoint, so a
 * single managed target process covers both protocols. For debugpy the
 * endpoint wait uses a grace period instead of TCP probing, because debugpy
 * treats probe connections as real debug sessions.
 * @param config - Session configuration
 * @returns Managed target, or null for attach-only sessions
 */
export async function launchTarget(
  config: DebugConfig,
): Promise<TargetController | null> {
  if (config["launch"] !== false) {
    await checkAdapterAvailability(config);
  }
  let spec: LaunchSpec | null;
  try {
    spec = buildLaunchSpec(config);
  } catch (err) {
    const code =
      typeof (err as { code?: unknown })?.code === "string"
        ? (err as { code: string }).code
        : "launch_failed";
    throw new LaunchError(code, err instanceof Error ? err.message : String(err));
  }
  if (!spec) return null;

  // The inspector port must be free before spawning: node --inspect
  // silently falls back to an incremented port when the requested one is
  // taken, which would make the endpoint wait below probe the wrong port
  // (possibly another process's inspector).
  if (config.protocol === "js-debug") {
    const inspectorPort = resolveCdpPort(config);
    if (await canConnect(config.host, inspectorPort, 200)) {
      throw new LaunchError(
        "port_in_use",
        `Inspector port ${config.host}:${inspectorPort} is already in use; choose another port or set an explicit cdpPort`,
      );
    }
  }

  const target = managedTargetFromSpec(spec);
  try {
    if (config.protocol === "py-debug" || config.protocol === "debugpy") {
      // debugpy treats every probe connection as a real debug session, so
      // TCP probing the endpoint would corrupt (or kill) the session.
      // Wait a fixed grace period for the listener to come up instead.
      await delay(2000);
    } else {
      // js-debug clients attach to the target's CDP inspector endpoint,
      // which is the resolved inspector port (config.port or an explicit
      // cdpPort).
      const waitPort =
        config.protocol === "js-debug" ? resolveCdpPort(config) : config.port;
      await waitForPort(
        config.host,
        waitPort,
        Math.min(config.timeout, 20000),
        target,
      );
    }
    return target;
  } catch (err) {
    await target.stop();
    throw err;
  }
}

// Public launch surface re-exported for backward-compatible imports.
export { LaunchError } from "./launch-types.js";
export type { LaunchSpec } from "./launch-types.js";
export { buildLaunchSpec, suggestLaunchCommand, buildWatchdogSpec, tokenizeCommand } from "./launch-spec.js";
export { ManagedTarget, managedTargetFromSpec } from "./managed-target.js";
