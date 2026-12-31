/**
 * trace-cmd toolchain helpers (Linux ftrace front-end)
 *
 * Thin wrapper around `trace-cmd record` / `trace-cmd report`. The kernel
 * ftrace interface is never touched directly: trace-cmd owns the tracefs
 * plumbing and we only compose commands, guard permissions and parse text.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { CommandResult } from "../types/index.js";

/** Supported ftrace tracers exposed by `native.ftrace` */
export type FtraceTracer = "function" | "function_graph";

/** Options for trace-cmd invocations */
export interface RunTraceOptions {
  timeout?: number;
  maxOutputBytes?: number;
  toolPaths?: Record<string, string>;
  outputDir?: string;
  runner?: ExternalCommandRunner;
}

/** Locate the trace-cmd executable */
export function resolveTraceCmdExecutable(
  options: RunTraceOptions = {},
): string | undefined {
  return resolveExecutable("trace-cmd", {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

/** Ensure trace-cmd is available, otherwise throw a guided PerfError */
export function ensureTraceCmd(options: RunTraceOptions = {}): string {
  const executable = resolveTraceCmdExecutable(options);
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'trace-cmd' was not found",
      [
        "Install trace-cmd (e.g. `apt install trace-cmd`) on the target host.",
        'Set plugins.perf.toolPaths["trace-cmd"] explicitly.',
        "As a fallback, use native.perf.trace (perf trace) for syscall timelines.",
      ],
    );
  }
  return executable;
}

/** Detect permission/tracefs failures in trace-cmd stderr */
function tracePermissionError(pid: number, stderr: string): PerfError | undefined {
  if (
    /permission denied|operation not permitted|not allowed|no permissions|/i.test(stderr) ||
    /tracefs|debugfs|not mounted|trace-cmd: Permission/i.test(stderr)
  ) {
    return new PerfError(
      PerfErrorCode.PermissionDenied,
      `trace-cmd cannot trace PID ${pid}: tracing is restricted`,
      [
        "Run as root or grant CAP_SYS_ADMIN.",
        "Verify tracefs is mounted at /sys/kernel/tracing (or /sys/kernel/debug/tracing).",
      ],
    );
  }
  return undefined;
}

async function runRaw(
  executable: string,
  args: string[],
  options: RunTraceOptions,
): Promise<CommandResult> {
  const runner = options.runner ?? new LocalCommandRunner();
  try {
    return await runner.run(executable, args, {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: options.maxOutputBytes }),
    });
  } catch (error) {
    if (error instanceof PerfError) {
      throw error;
    }
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `Failed to run trace-cmd: ${(error as Error).message}`,
      ["Verify trace-cmd permissions and kernel ftrace support."],
      { cause: error },
    );
  }
}

/** Run `trace-cmd record` for one bounded window and return the trace.dat path */
export async function runTraceCmdRecord(
  pid: number,
  options: RunTraceOptions & { tracer?: FtraceTracer; durationMs?: number } = {},
): Promise<{ dataFile: string; durationMs: number }> {
  const executable = ensureTraceCmd(options);
  const tracer = options.tracer ?? "function_graph";
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const outputDir = options.outputDir ?? os.tmpdir();
  await fs.mkdir(outputDir, { recursive: true });
  const dataFile = path.join(outputDir, `trace-${pid}-${Date.now()}.dat`);
  const args = [
    "record",
    "-p",
    tracer,
    "-P",
    String(pid),
    "-o",
    dataFile,
    "--",
    "sleep",
    String(durationSecs),
  ];
  const result = await runRaw(executable, args, options);
  if (result.exitCode !== 0) {
    const permission = tracePermissionError(
      pid,
      `${result.stdout}\n${result.stderr}`,
    );
    if (permission !== undefined) {
      throw permission;
    }
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `trace-cmd record failed for PID ${pid}: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Check trace-cmd version and that the target PID is still running."],
    );
  }
  return { dataFile, durationMs: durationSecs * 1000 };
}

/** Run `trace-cmd report` on a trace.dat file */
export async function runTraceCmdReport(
  dataFile: string,
  options: RunTraceOptions = {},
): Promise<CommandResult> {
  const executable = ensureTraceCmd(options);
  const result = await runRaw(executable, ["report", "-i", dataFile], options);
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `trace-cmd report failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Verify the trace.dat file is readable and complete."],
    );
  }
  return result;
}
