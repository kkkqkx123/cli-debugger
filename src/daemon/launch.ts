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
import type { DebugConfig } from "../types/config.js";
import type { TargetController } from "./backend.js";

/** Launch configuration error */
export class LaunchError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "LaunchError";
  }
}

/** Resolved command used to start a target or adapter */
export interface LaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

const JAVASCRIPT_ADAPTER_HINT =
  "js-debug requires launchCommand (for example a vscode-js-debug adapter command)";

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

function buildCustomSpec(
  config: DebugConfig,
  launchCommand: string,
  program: string | undefined,
): LaunchSpec {
  const launchArgs = argsOption(config);
  const tokens = tokenizeCommand(launchCommand);
  if (tokens.length === 0) {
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
    command: substitute(tokens[0]!, config, program),
    args,
    env: config["env"] as Record<string, string> | undefined,
    cwd: stringOption(config, "cwd"),
  };
}

/**
 * Build a launch spec for the configured protocol.
 * @param config - Session configuration
 * @returns Launch spec, or null when the session is attach-only
 */
export function buildLaunchSpec(config: DebugConfig): LaunchSpec | null {
  if (config["launch"] === false) return null;
  const program = stringOption(config, "program");
  const launchCommand = stringOption(config, "launchCommand");

  if (launchCommand) {
    return buildCustomSpec(config, launchCommand, program);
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
      if (!program) return null;
      throw new LaunchError("launch_command_required", JAVASCRIPT_ADAPTER_HINT);
    default:
      return null;
  }
}

/** Daemon-owned child process implementing TargetController */
export class ManagedTarget implements TargetController {
  readonly managed = true;
  readonly pid: number | undefined;
  private child: ChildProcess;
  private stderrLines: string[] = [];
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private spawnError: Error | null = null;
  private readonly exitPromise: Promise<void>;
  private resolveExit!: () => void;

  constructor(spec: LaunchSpec) {
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    this.child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.pid = this.child.pid;
    this.child.stderr?.on("data", (chunk: Buffer | string) => {
      this.appendStderr(String(chunk));
    });
    this.child.stdout?.on("data", () => {
      // Stdout is not part of the debug protocol; drain it to avoid backpressure.
    });
    this.child.once("error", (err) => {
      this.spawnError = err;
      this.finishExit(null, null);
    });
    this.child.once("exit", (code, signal) => {
      this.finishExit(code, signal);
    });
  }

  /** Whether the child has exited or failed to spawn */
  get exited(): boolean {
    return this.exitInfo !== null;
  }

  /** Last captured stderr lines, for diagnostics */
  get stderrTail(): string {
    return this.stderrLines.slice(-50).join("\n");
  }

  /** Error reported by spawn, if any */
  get error(): Error | null {
    return this.spawnError;
  }

  /**
   * Stop the child process with a graceful signal, then force kill.
   */
  async stop(): Promise<void> {
    if (this.exited) return;
    this.child.kill("SIGTERM");
    const stopped = await Promise.race([
      this.exitPromise.then(() => true),
      delay(2000).then(() => false),
    ]);
    if (!stopped && !this.exited) {
      this.child.kill("SIGKILL");
      await Promise.race([this.exitPromise, delay(500)]);
    }
  }

  private appendStderr(text: string): void {
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length > 0) this.stderrLines.push(line);
    }
    if (this.stderrLines.length > 200) {
      this.stderrLines.splice(0, this.stderrLines.length - 200);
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

/**
 * Launch and wait for the debug endpoint when the session is launchable.
 * @param config - Session configuration
 * @returns Managed target, or null for attach-only sessions
 */
export async function launchTarget(
  config: DebugConfig,
): Promise<TargetController | null> {
  const spec = buildLaunchSpec(config);
  if (!spec) return null;
  const target = managedTargetFromSpec(spec);
  try {
    await waitForPort(
      config.host,
      config.port,
      Math.min(config.timeout, 20000),
      target,
    );
    return target;
  } catch (err) {
    await target.stop();
    throw err;
  }
}