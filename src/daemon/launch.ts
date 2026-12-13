/**
 * Managed target launch
 *
 * Builds launch commands for protocols that can start their own target or
 * adapter, spawns them as daemon-owned children and waits for the debug
 * endpoint to accept connections. LLDB keeps its internal bridge launch.
 */

import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { Readable } from "node:stream";
import type { DebugConfig } from "../types/config.js";
import { isLoopbackHost } from "../types/config.js";
import type { TargetController, TargetOutputLine } from "./backend.js";
import { resolveCdpPort } from "../protocol/js-debug/adapter.js";
import { hostingFromDebugConfig } from "../protocol/dap/hosting.js";
import { APIError } from "../protocol/errors.js";

/** Launch configuration error */
export class LaunchError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "LaunchError";
  }

  /** Convert to JSON-serializable object */
  toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message };
  }
}

/** Resolved command used to start a target or adapter */
export interface LaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

/**
 * Environment switch that disables the target watchdog reaper. Intended for
 * tests and exotic environments; production daemons should keep it enabled.
 */
const WATCHDOG_DISABLE_ENV = "CLI_DEBUGGER_NO_TARGET_WATCHDOG";


/** Maximum buffered target output lines before the oldest are evicted */
const MAX_TARGET_OUTPUT_LINES = 2000;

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

function stringOption(config: DebugConfig, key: string): string | undefined {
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

/** Daemon-owned child process implementing TargetController */
export class ManagedTarget implements TargetController {
  readonly managed = true;
  /**
   * Process-group leader pid. On POSIX with the watchdog shim this is the
   * shim pid (the group id used for group signaling); without the shim it
   * is the target process itself. Use {@link targetPid} for the real
   * target process pid.
   */
  readonly pid: number | undefined;
  private child: ChildProcess;
  private readonly processGroup: boolean;
  private readonly wrapped: boolean;
  private targetPidValue: number | undefined;
  private stopping = false;
  private stderrLines: string[] = [];
  private outputLines: TargetOutputLine[] = [];
  private lineTails: { stdout: string; stderr: string } = { stdout: "", stderr: "" };
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private spawnError: Error | null = null;
  private readonly exitPromise: Promise<void>;
  private resolveExit!: () => void;

  constructor(spec: LaunchSpec) {
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    // POSIX targets run under the watchdog shim, which owns the process
    // group. Spawning it detached makes the group id equal to the shim pid,
    // so stop() can signal the whole group (target plus its children).
    const shimSpec = buildWatchdogSpec(spec);
    this.wrapped = shimSpec !== null;
    const effectiveSpec = shimSpec ?? spec;
    this.processGroup = process.platform !== "win32";
    // When wrapped, the fourth pipe carries the shim's target-pid report.
    this.child = spawn(effectiveSpec.command, effectiveSpec.args, {
      cwd: effectiveSpec.cwd,
      env: { ...process.env, ...effectiveSpec.env },
      stdio: this.wrapped
        ? ["ignore", "pipe", "pipe", "pipe"]
        : ["ignore", "pipe", "pipe"],
      detached: this.processGroup,
    });
    this.pid = this.child.pid;
    if (!this.wrapped) this.targetPidValue = this.child.pid;
    this.listenTargetPidReport();
    this.child.stderr?.on("data", (chunk: Buffer | string) => {
      this.appendStderr(String(chunk));
      this.appendOutput(String(chunk), "stderr");
    });
    this.child.stdout?.on("data", (chunk: Buffer | string) => {
      this.appendOutput(String(chunk), "stdout");
    });
    this.child.once("error", (err) => {
      this.spawnError = err;
      this.finishExit(null, null);
    });
    this.child.once("exit", (code, signal) => {
      this.finishExit(code, signal);
      // The shim exiting outside of stop() means it was killed on its own
      // (SIGKILL, OOM killer, ...). The group id equals the shim pid and
      // outlives it, so the orphaned target is still reachable and gets
      // reaped here. On the normal forwarding path the target already
      // exited and the kill is a harmless ESRCH.
      if (!this.stopping) this.reapOrphanedGroup();
    });
  }

  /**
   * Pid of the real target process. Equal to {@link pid} when the watchdog
   * shim is not used; when wrapped, the shim reports the target pid over
   * the extra pipe and this stays undefined until the report arrives.
   */
  get targetPid(): number | undefined {
    return this.targetPidValue;
  }

  /** Whether the child has exited or failed to spawn */
  get exited(): boolean {
    return this.exitInfo !== null;
  }

  /** Resolves when the child process exits or fails to spawn */
  get exit(): Promise<void> {
    return this.exitPromise;
  }

  /** Last captured stderr lines, for diagnostics */
  get stderrTail(): string {
    return this.stderrLines.slice(-50).join("\n");
  }

  /**
   * Drain captured target process output (stdout and stderr) line by line.
   * The daemon calls this from its poll loop and forwards the lines into
   * the session event buffer as `output` events.
   */
  drainOutput(): TargetOutputLine[] {
    const drained = this.outputLines;
    this.outputLines = [];
    return drained;
  }

  /** Error reported by spawn, if any */
  get error(): Error | null {
    return this.spawnError;
  }

  /**
   * Read the shim's target-pid report from the extra stdio pipe (fd 3 of
   * the shim). One JSON object per line; malformed or unknown lines are
   * ignored. Reporting is best-effort.
   */
  private listenTargetPidReport(): void {
    const report = this.child.stdio?.[3];
    if (!(report instanceof Readable)) return;
    let buffer = "";
    report.setEncoding("utf8");
    report.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          const parsed = JSON.parse(line) as { targetPid?: unknown };
          if (typeof parsed.targetPid === "number") {
            this.targetPidValue = parsed.targetPid;
          }
        } catch {
          // Malformed report; ignore
        }
      }
    });
    report.on("error", () => {
      // Reporting is best-effort; diagnostics only
    });
  }

  /**
   * Kill the whole process group when the watchdog shim died on its own.
   * The group id equals the shim pid and outlives it, so any orphaned
   * target process (and its helpers) is still reachable and gets reaped.
   * When the group is already empty the kill fails with ESRCH harmlessly.
   */
  private reapOrphanedGroup(): void {
    if (!this.wrapped || !this.processGroup || !this.pid) return;
    try {
      process.kill(-this.pid, "SIGKILL");
      this.appendStderr(
        "[cli-debugger] watchdog shim exited unexpectedly; reaped the orphaned target process group",
      );
    } catch {
      // Group already gone; nothing to reap
    }
  }

  /** Whether any process still belongs to the shim's process group */
  private groupAlive(): boolean {
    if (!this.wrapped || !this.processGroup || !this.pid) return !this.exited;
    try {
      process.kill(-this.pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Poll until the process group drains or the timeout expires. Waiting on
   * the group (instead of only the shim exit event) keeps stop() correct
   * even when the shim is killed on its own, and gives graceful targets
   * their full window before the SIGKILL escalation.
   */
  private async awaitGroupDrain(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!this.groupAlive()) return true;
      if (Date.now() >= deadline) return false;
      await delay(50);
    }
  }

  private signalGroup(signal: NodeJS.Signals): void {
    if (this.processGroup && this.pid) {
      try {
        process.kill(-this.pid, signal);
        return;
      } catch {
        // Fall back to a single-process signal below
      }
    }
    this.child.kill(signal);
  }

  /**
   * Stop the target process tree with a graceful signal, then force kill.
   * On POSIX the whole process group is signaled so targets that spawn
   * helpers cannot survive as orphans. Completion is detected via the
   * process group draining, which stays correct even when the watchdog
   * shim is killed separately mid-stop.
   */
  async stop(): Promise<void> {
    if (this.exited) return;
    this.stopping = true;
    this.signalGroup("SIGTERM");
    if (await this.awaitGroupDrain(2000)) return;
    this.signalGroup("SIGKILL");
    if (await this.awaitGroupDrain(500)) return;
    this.signalGroup("SIGKILL");
  }

  private appendStderr(text: string): void {
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length > 0) this.stderrLines.push(line);
    }
    if (this.stderrLines.length > 200) {
      this.stderrLines.splice(0, this.stderrLines.length - 200);
    }
  }

  /**
   * Buffer a raw output chunk by splitting it into complete lines. Trailing
   * partial lines stay in the per-stream tail until the next chunk arrives.
   */
  private appendOutput(chunk: string, stream: "stdout" | "stderr"): void {
    const combined = this.lineTails[stream] + chunk;
    const lines = combined.split(/\r?\n/);
    this.lineTails[stream] = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim().length > 0) this.outputLines.push({ text: line, stream });
    }
    if (this.outputLines.length > MAX_TARGET_OUTPUT_LINES) {
      this.outputLines.splice(0, this.outputLines.length - MAX_TARGET_OUTPUT_LINES);
    }
  }

  private finishExit(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.exitInfo) return;
    this.exitInfo = { code, signal };
    this.resolveExit();
  }
}

/**
 * Create a managed target from a launch spec.
 * @param spec - Launch specification
 */
export function managedTargetFromSpec(spec: LaunchSpec): ManagedTarget {
  return new ManagedTarget(spec);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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