/**
 * Launch command construction
 *
 * Builds the command line used to start a target or adapter for each
 * supported protocol, plus the POSIX watchdog shim that reaps the target
 * process group when the daemon dies.
 */

import path from "node:path";
import type { DebugConfig } from "../types/config.js";
import { isLoopbackHost } from "../types/config.js";
import { resolveCdpPort } from "../protocol/js-debug/adapter.js";
import { hostingFromDebugConfig } from "../protocol/dap/hosting.js";
import { APIError } from "../protocol/errors.js";
import { LaunchError, type LaunchSpec } from "./launch-types.js";

/**
 * Environment switch that disables the target watchdog reaper. Intended for
 * tests and exotic environments; production daemons should keep it enabled.
 */
const WATCHDOG_DISABLE_ENV = "CLI_DEBUGGER_NO_TARGET_WATCHDOG";

/**
 * POSIX watchdog shim. It owns the target process group and survives the
 * daemon long enough to kill the target when the daemon dies (even via
 * SIGKILL, which normal exit handlers cannot observe). The shim polls its
 * parent pid: when the daemon is gone it SIGKILLs the whole group.
 *
 * The shim also reports to the daemon over fd 3 (an extra stdio pipe): the
 * real target pid as soon as it is spawned, so the daemon can expose the
 * actual target pid instead of the shim pid.
 */
const TARGET_REAPER_SCRIPT = `
const child_process = require("child_process");
const fs = require("fs");
const owner = process.ppid;
const argv = process.argv.slice(1).filter((a) => a !== "--");
const cmd = argv[0];
if (!cmd) process.exit(2);
function report(payload) {
  try { fs.writeSync(3, JSON.stringify(payload) + "\\n"); } catch {}
}
let child;
try {
  child = child_process.spawn(cmd, argv.slice(1), {
    stdio: ["ignore", "inherit", "inherit"],
  });
} catch (err) {
  process.stderr.write("target reaper: cannot spawn " + cmd + ": " + err.message + "\\n");
  process.exit(127);
}
child.on("spawn", () => {
  if (child.pid) report({ targetPid: child.pid });
});
function reap() {
  if (process.ppid === owner) return;
  try { process.kill(-process.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
  process.exit(0);
}
setInterval(reap, 200);
child.on("exit", (code, signal) => {
  process.exit(code == null ? (signal ? 1 : 0) : code);
});
child.on("error", (err) => {
  process.stderr.write("target reaper: " + err.message + "\\n");
  process.exit(127);
});
`;

function watchdogEnabled(): boolean {
  return process.platform !== "win32" && process.env[WATCHDOG_DISABLE_ENV] !== "1";
}

/**
 * Wrap a launch spec into the POSIX watchdog shim so the target process is
 * reaped even when the daemon is killed with SIGKILL. The shim reports the
 * real target pid back to the daemon over an extra stdio pipe (fd 3).
 * @param spec - Original launch specification
 * @returns Watchdog spec, or null when the platform cannot support it
 */
export function buildWatchdogSpec(spec: LaunchSpec): LaunchSpec | null {
  if (!watchdogEnabled()) return null;
  return {
    command: process.execPath,
    args: ["-e", TARGET_REAPER_SCRIPT, "--", spec.command, ...spec.args],
    env: spec.env,
    cwd: spec.cwd,
  };
}

/**
 * Split a command line into tokens, honoring single/double quotes and
 * backslash escapes. This intentionally does not perform shell expansion.
 * @param command - Command line string
 */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (const char of command) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export function stringOption(config: DebugConfig, key: string): string | undefined {
  const value = config[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function argsOption(config: DebugConfig): string[] {
  const value = config["launchArgs"];
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item));
}

function substitute(
  token: string,
  config: DebugConfig,
  program: string | undefined,
): string {
  return token
    .replaceAll("{host}", config.host)
    .replaceAll("{port}", String(config.port))
    .replaceAll("{program}", program ?? "");
}

function javaCommand(config: DebugConfig): string {
  const explicit = stringOption(config, "javaPath");
  if (explicit) return explicit;
  const javaHome = process.env["JAVA_HOME"];
  return javaHome ? path.join(javaHome, "bin", "java") : "java";
}

function buildJdwpSpec(config: DebugConfig, program: string): LaunchSpec {
  const args = [
    `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=${config.host}:${config.port}`,
  ];
  if (program.endsWith(".jar")) {
    args.push("-jar", program);
  } else if (program.endsWith(".class")) {
    args.push("-cp", path.dirname(program), path.basename(program, ".class"));
  } else {
    args.push(program);
  }
  args.push(...argsOption(config));
  return {
    command: javaCommand(config),
    args,
    env: config["env"] as Record<string, string> | undefined,
    cwd: stringOption(config, "cwd"),
  };
}

function buildDlvSpec(config: DebugConfig, program: string): LaunchSpec {
  return {
    command: stringOption(config, "dlvPath") ?? "dlv",
    args: [
      "--headless",
      `--listen=${config.host}:${config.port}`,
      "--api-version=2",
      "--accept-multiclient",
      "exec",
      program,
      "--",
      ...argsOption(config),
    ],
    env: config["env"] as Record<string, string> | undefined,
    cwd: stringOption(config, "cwd"),
  };
}

function buildDebugpySpec(config: DebugConfig, program: string): LaunchSpec {
  return {
    command: stringOption(config, "pythonPath") ?? "python3",
    args: [
      "-m",
      "debugpy",
      "--listen",
      `${config.host}:${config.port}`,
      "--wait-for-client",
      program,
      ...argsOption(config),
    ],
    env: config["env"] as Record<string, string> | undefined,
    cwd: stringOption(config, "cwd"),
  };
}

function buildJsDebugSpec(config: DebugConfig, program: string): LaunchSpec {
  // config.port is the inspector port itself (or an explicit cdpPort);
  // the js-debug client connects to the same port after spawn and pauses
  // the target on attach (entry pause) for launch sessions.
  const cdpPort = resolveCdpPort(config);
  const nodePath = stringOption(config, "nodePath") ?? process.execPath;
  return {
    command: nodePath,
    args: [`--inspect=${config.host}:${cdpPort}`, program, ...argsOption(config)],
    env: config["env"] as Record<string, string> | undefined,
    cwd: stringOption(config, "cwd"),
  };
}

function buildCustomSpec(
  config: DebugConfig,
  launchCommand: string,
  program: string | undefined,
): LaunchSpec {
  const launchArgs = argsOption(config);
  const tokens = tokenizeCommand(launchCommand);
  const executable = tokens[0];
  if (executable === undefined) {
    throw new LaunchError("launch_command_required", "launchCommand is empty");
  }
  const args: string[] = [];
  for (const token of tokens.slice(1)) {
    if (token === "{args}") {
      args.push(...launchArgs);
    } else {
      args.push(substitute(token, config, program));
    }
  }
  return {
    command: substitute(executable, config, program),
    args,
    env: config["env"] as Record<string, string> | undefined,
    cwd: stringOption(config, "cwd"),
  };
}

/** Example custom launch command per attach-only protocol */
export function suggestLaunchCommand(protocol: string): string {
  if (protocol === "dotnet") {
    return "dotnet-debug-adapter --host {host} --port {port}";
  }
  if (protocol === "ruby") {
    return "rdbg --host {host} --port {port} -- {program} {args}";
  }
  return "php-debug-adapter --host {host} --port {port}";
}

/**
 * Whether the DAP client will spawn the adapter itself via a valid
 * `adapterHosting` section. A malformed section is converted into a
 * LaunchError so invalid input fails fast at launch time instead of
 * surfacing later during the DAP handshake.
 */
function hasHostedAdapter(config: DebugConfig): boolean {
  try {
    return hostingFromDebugConfig(config) !== undefined;
  } catch (err) {
    if (err instanceof APIError) {
      throw new LaunchError("invalid_adapter_hosting", err.message);
    }
    throw err;
  }
}

/**
 * Build a launch spec for the configured protocol.
 * Custom commands support placeholders for host, port, program and args.
 * @param config - Session configuration
 * @returns Launch spec, or null when the session is attach-only
 */
export function buildLaunchSpec(config: DebugConfig): LaunchSpec | null {
  if (config["launch"] === false) return null;
  if (!isLoopbackHost(String(config.host ?? "")) && stringOption(config, "launchCommand") === undefined && stringOption(config, "program") !== undefined) {
    throw new LaunchError(
      "remote_launch_not_supported",
      `Launch with a remote host '${config.host}' is not supported; start the target on the remote host and use attach, or connect via port forwarding to a loopback address`,
    );
  }
  const program = stringOption(config, "program");
  const launchCommand = stringOption(config, "launchCommand");

  if (launchCommand) {
    return buildCustomSpec(config, launchCommand, program);
  }

  if ((config.protocol === "dotnet" || config.protocol === "ruby" || config.protocol === "php") && config["launch"] !== false && !launchCommand) {
    // A valid adapterHosting section makes the DAP client spawn the adapter
    // itself, so the daemon can accept the session without launching a
    // target process (the adapter hosts the program or attaches externally).
    if (hasHostedAdapter(config)) {
      return null;
    }
    throw new LaunchError(
      "launch_unsupported",
      `Protocol '${config.protocol}' does not manage local launch; configure adapterHosting (command that starts the adapter), start the adapter manually and connect with --no-launch --attach host:port, or provide --launch-command (example: ${suggestLaunchCommand(config.protocol)})`,
    );
  }

  switch (config.protocol) {
    case "lldb":
      // The LLDB bridge owns target launch/attach.
      return null;
    case "jdwp":
      return program ? buildJdwpSpec(config, program) : null;
    case "dlv":
      return program ? buildDlvSpec(config, program) : null;
    case "py-debug":
    case "debugpy":
      return program ? buildDebugpySpec(config, program) : null;
    case "js-debug":
      // The js-debug target (node --inspect) is spawned by the daemon;
      // the client attaches directly to its CDP inspector endpoint and
      // pauses it on attach (entry pause) for launch sessions.
      return program ? buildJsDebugSpec(config, program) : null;
    default:
      return null;
  }
}
