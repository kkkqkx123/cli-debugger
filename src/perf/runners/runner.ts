/**
 * External command runner
 *
 * Spawns profiling tools without a shell, enforces timeouts and output
 * limits, and terminates the whole process group on cancellation.
 */

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import type { ChildProcess } from "node:child_process";
import process from "node:process";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { CommandResult } from "../types/index.js";

/** Options for a single command execution */
export interface CommandRunOptions {
  /** Whitelist argument characters (default true) */
  validateArgs?: boolean;
  /** Skip the whitelist for script-style tools; still no shell */
  rawArgs?: boolean;
  /** Timeout in milliseconds (default 30000) */
  timeout?: number;
  /** Maximum captured bytes per stream (default 16MB) */
  maxOutputBytes?: number;
  cwd?: string;
  env?: Record<string, string>;
  allowDestructive?: boolean;
}

/** Handle for a long-running command */
export interface AsyncCommandHandle {
  cancel(): Promise<void>;
  wait(): Promise<CommandResult>;
}

/** Command runner contract, implemented locally or via daemon IPC */
export interface ExternalCommandRunner {
  run(
    executable: string,
    args: string[],
    options?: CommandRunOptions,
  ): Promise<CommandResult>;
  runAsync(
    executable: string,
    args: string[],
    options?: CommandRunOptions,
  ): Promise<AsyncCommandHandle>;
  /** Read a file produced by a remote tool */
  readFile?(path: string): Promise<Buffer>;
  /** Remove a file produced by a remote tool */
  removeFile?(path: string): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const ARGUMENT_PATTERN = /^[A-Za-z0-9_./:=,@%+[\]()-]+$/;

interface ResolvedOptions {
  validateArgs: boolean;
  rawArgs: boolean;
  timeout: number;
  maxOutputBytes: number;
  cwd?: string;
  env: Record<string, string>;
}

function resolveOptions(options: CommandRunOptions = {}): ResolvedOptions {
  return {
    validateArgs: options.validateArgs ?? true,
    rawArgs: options.rawArgs ?? false,
    timeout: options.timeout ?? DEFAULT_TIMEOUT_MS,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: options.env ?? {},
  };
}

function validateArguments(args: string[], options: ResolvedOptions): void {
  if (options.rawArgs || !options.validateArgs) {
    return;
  }
  for (const arg of args) {
    if (!ARGUMENT_PATTERN.test(arg)) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid command argument: '${arg}'`,
        [
          "Arguments may only contain letters, digits and _./:=,@%+[]()- characters.",
          "Use rawArgs for script-style tools that require spaces or quotes.",
        ],
      );
    }
  }
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) {
    child.kill(signal);
    return;
  }
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to single-process kill
    }
  }
  child.kill(signal);
}

interface SpawnedProcess {
  child: ChildProcess;
  result: Promise<CommandResult>;
  cancel: () => Promise<void>;
}

function spawnProcess(
  executable: string,
  args: string[],
  options: CommandRunOptions,
): SpawnedProcess {
  const resolved = resolveOptions(options);
  validateArguments(args, resolved);

  const child = spawn(executable, args, {
    ...(resolved.cwd === undefined ? {} : { cwd: resolved.cwd }),
    env: { ...process.env, ...resolved.env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });

  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let truncated = false;
  let timedOut = false;
  let cancelled = false;
  let settled = false;
  const startedAt = Date.now();

  const result = new Promise<CommandResult>((resolve, reject) => {
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      if (timedOut) {
        reject(
          new PerfError(
            PerfErrorCode.CommandTimeout,
            `Command '${executable}' timed out after ${resolved.timeout}ms`,
            [
              "Increase the perf timeout configuration.",
              "Reduce sampling duration for long-running tools.",
            ],
          ),
        );
        return;
      }
      resolve({
        exitCode: cancelled ? 130 : child.exitCode ?? -1,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        ...(truncated ? { truncated: true } : {}),
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, "SIGTERM");
      const killTimer = setTimeout(() => {
        killProcessTree(child, "SIGKILL");
      }, 2000);
      killTimer.unref();
    }, resolved.timeout);
    timeoutTimer.unref();

    const collect = (
      chunk: Buffer,
      stream: "stdout" | "stderr",
    ): void => {
      const bytes = chunk.byteLength;
      if (stream === "stdout") {
        if (stdoutBytes + bytes > resolved.maxOutputBytes) {
          truncated = true;
          killProcessTree(child, "SIGTERM");
          return;
        }
        stdoutBytes += bytes;
        stdout += chunk.toString("utf8");
      } else {
        if (stderrBytes + bytes > resolved.maxOutputBytes) {
          truncated = true;
          killProcessTree(child, "SIGTERM");
          return;
        }
        stderrBytes += bytes;
        stderr += chunk.toString("utf8");
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => collect(chunk, "stderr"));
    child.on("error", (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      reject(
        new PerfError(
          PerfErrorCode.SpawnFailed,
          `Failed to spawn '${executable}': ${error.message}`,
          [
            "Check that the tool is installed and executable.",
            `Resolved executable: ${executable}`,
          ],
          { cause: error },
        ),
      );
    });
    child.on("close", () => finish());
  });

  const cancel = async (): Promise<void> => {
    if (settled) {
      return;
    }
    cancelled = true;
    killProcessTree(child, "SIGTERM");
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    if (!settled) {
      killProcessTree(child, "SIGKILL");
    }
  };

  return { child, result, cancel };
}

/** Local command runner */
export class LocalCommandRunner implements ExternalCommandRunner {
  async run(
    executable: string,
    args: string[],
    options: CommandRunOptions = {},
  ): Promise<CommandResult> {
    return spawnProcess(executable, args, options).result;
  }

  async runAsync(
    executable: string,
    args: string[],
    options: CommandRunOptions = {},
  ): Promise<AsyncCommandHandle> {
    const processHandle = spawnProcess(executable, args, options);
    return {
      cancel: processHandle.cancel,
      wait: () => processHandle.result,
    };
  }

  async readFile(filePath: string): Promise<Buffer> {
    return fs.readFile(filePath);
  }

  async removeFile(filePath: string): Promise<void> {
    await fs.rm(filePath, { force: true });
  }
}