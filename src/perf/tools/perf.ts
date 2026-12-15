/**
 * perf toolchain helpers (Linux only)
 *
 * Wraps `perf stat / record / report / top` plus off-CPU, c2c and lock
 * subcommands. Every entry point checks platform, paranoid level and
 * tool presence before spawning so callers can degrade gracefully.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import { SshCommandRunner } from "../runners/ssh-runner.js";
import { DaemonCommandRunner } from "../runners/daemon-runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { readPerfEventParanoid } from "./proc.js";
import type { CommandResult } from "../types/index.js";

/** Options for perf invocations */
export interface RunPerfOptions {
  timeout?: number;
  maxOutputBytes?: number;
  toolPaths?: Record<string, string>;
  outputDir?: string;
  runner?: ExternalCommandRunner;
}

/** Locate the perf executable */
export function resolvePerfExecutable(options: RunPerfOptions = {}): string | undefined {
  return resolveExecutable("perf", {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

/** Check perf availability including kernel paranoid level */
export async function checkPerfAvailable(
  options: RunPerfOptions = {},
): Promise<{ available: boolean; reason?: string; suggestions: string[] }> {
  const remote = options.runner instanceof SshCommandRunner || options.runner instanceof DaemonCommandRunner;
  if (remote) {
    // The target host owns platform/permission checks; a local probe is meaningless.
    return { available: true, suggestions: [] };
  }
  if (process.platform !== "linux") {
    return {
      available: false,
      reason: `perf is only supported on Linux (current: ${process.platform})`,
      suggestions: [
        "On macOS use sample or spindown; on Windows use wpr.",
        "Run the analysis on a Linux host or through the daemon.",
      ],
    };
  }
  if (resolvePerfExecutable(options) === undefined) {
    return {
      available: false,
      reason: "Executable 'perf' was not found",
      suggestions: [
        "Install linux-tools / linux-perf matching the running kernel.",
        'Set plugins.perf.toolPaths["perf"] explicitly.',
      ],
    };
  }
  const paranoid = await readPerfEventParanoid();
  const privileged =
    typeof process.geteuid === "function" && process.geteuid() === 0;
  if (paranoid !== undefined && paranoid > 1 && !privileged) {
    return {
      available: false,
      reason: `kernel.perf_event_paranoid is ${paranoid}, unprivileged sampling is restricted`,
      suggestions: [
        "Run with CAP_PERFMON or as root.",
        "Ask an administrator to set kernel.perf_event_paranoid to -1 or 1.",
        "Use async-profiler wall mode or language-level profilers instead.",
      ],
    };
  }
  return { available: true, suggestions: [] };
}

/** Ensure perf can run, otherwise throw a guided PerfError */
export async function ensurePerfAvailable(options: RunPerfOptions = {}): Promise<string> {
  const executable = resolvePerfExecutable(options);
  const remote = options.runner instanceof SshCommandRunner || options.runner instanceof DaemonCommandRunner;
  if (remote) {
    if (executable === undefined) {
      throw new PerfError(PerfErrorCode.ToolNotFound, "perf is unavailable on the target host", [
        "Install linux-tools / linux-perf on the target host.",
      ]);
    }
    return executable;
  }
  if (process.platform !== "linux" || executable === undefined) {
    const check = await checkPerfAvailable(options);
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      check.reason ?? "perf is unavailable",
      check.suggestions,
    );
  }
  const paranoid = await readPerfEventParanoid();
  const privileged =
    typeof process.geteuid === "function" && process.geteuid() === 0;
  if (paranoid !== undefined && paranoid > 1 && !privileged) {
    throw new PerfError(
      PerfErrorCode.PermissionDenied,
      `perf is restricted by kernel.perf_event_paranoid=${paranoid}`,
      [
        "Run with CAP_PERFMON or as root.",
        "Ask an administrator to lower kernel.perf_event_paranoid.",
      ],
    );
  }
  return executable;
}

async function runRaw(
  executable: string,
  args: string[],
  options: RunPerfOptions,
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
      `Failed to run perf: ${(error as Error).message}`,
      ["Verify perf permissions and kernel support."],
      { cause: error },
    );
  }
}

/** Run `perf stat -p <pid>` for one measurement window */
export async function runPerfStat(
  pid: number,
  options: RunPerfOptions & { durationMs?: number; events?: string[] } = {},
): Promise<CommandResult> {
  const executable = await ensurePerfAvailable(options);
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const args = ["stat", "-p", String(pid), "sleep", String(durationSecs)];
  if (options.events !== undefined && options.events.length > 0) {
    args.splice(1, 0, "-e", options.events.join(","));
  }
  const result = await runRaw(executable, args, options);
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf stat failed for PID ${pid}: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Check CAP_PERFMON and kernel.perf_event_paranoid."],
    );
  }
  return result;
}

/** Run `perf record -p <pid>` and return the perf.data path */
export async function runPerfRecord(
  pid: number,
  options: RunPerfOptions & {
    durationMs?: number;
    frequency?: number;
    callGraph?: boolean;
    outputDir?: string;
    extraArgs?: string[];
  } = {},
): Promise<{ dataFile: string; durationMs: number }> {
  const executable = await ensurePerfAvailable(options);
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const outputDir = options.outputDir ?? os.tmpdir();
  await fs.mkdir(outputDir, { recursive: true });
  const dataFile = path.join(outputDir, `perf-${pid}-${Date.now()}.data`);
  const args = [
    "record",
    "-p",
    String(pid),
    "-F",
    String(options.frequency ?? 99),
    ...(options.callGraph === false ? [] : ["-g"]),
    "-o",
    dataFile,
    "--",
    "sleep",
    String(durationSecs),
  ];
  if (options.extraArgs !== undefined) {
    args.push(...options.extraArgs);
  }
  const result = await runRaw(executable, args, options);
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf record failed for PID ${pid}: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Check CAP_PERFMON and that the target is still running."],
    );
  }
  return { dataFile, durationMs: durationSecs * 1000 };
}

/** Run `perf report --stdio` (or --stdio --folded) on a perf.data file */
export async function runPerfReport(
  dataFile: string,
  options: RunPerfOptions & { folded?: boolean } = {},
): Promise<CommandResult> {
  const executable = await ensurePerfAvailable(options);
  const args =
    options.folded === true
      ? ["report", "-i", dataFile, "--stdio", "--folded"]
      : ["report", "-i", dataFile, "--stdio"];
  const result = await runRaw(executable, args, { ...options, rawArgs: true } as RunPerfOptions);
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf report failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Verify the perf.data file is readable and complete."],
    );
  }
  return result;
}

/** Run `perf lock record/record` style lock tracing (best effort) */
export async function runPerfLock(
  pid: number,
  options: RunPerfOptions & { durationMs?: number } = {},
): Promise<CommandResult> {
  const executable = await ensurePerfAvailable(options);
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  return runRaw(
    executable,
    ["lock", "record", "-p", String(pid), "sleep", String(durationSecs)],
    options,
  );
}

/** Run `perf c2c record -p <pid>` for false-sharing analysis (best effort) */
export async function runPerfC2c(
  pid: number,
  options: RunPerfOptions & { durationMs?: number } = {},
): Promise<{ dataFile: string; durationMs: number }> {
  const executable = await ensurePerfAvailable(options);
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const outputDir = options.outputDir ?? os.tmpdir();
  await fs.mkdir(outputDir, { recursive: true });
  const dataFile = path.join(outputDir, `c2c-${pid}-${Date.now()}.data`);
  const result = await runRaw(
    executable,
    ["c2c", "record", "-p", String(pid), "-o", dataFile, "--", "sleep", String(durationSecs)],
    options,
  );
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf c2c failed for PID ${pid}: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["c2c needs supported hardware counters; try perf lock or helgrind instead."],
    );
  }
  return { dataFile, durationMs: durationSecs * 1000 };
}

/** Run `perf mem record -p <pid>` for one measurement window */
export async function runPerfMemRecord(
  pid: number,
  options: RunPerfOptions & { durationMs?: number } = {},
): Promise<{ dataFile: string; durationMs: number }> {
  const executable = await ensurePerfAvailable(options);
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const outputDir = options.outputDir ?? os.tmpdir();
  await fs.mkdir(outputDir, { recursive: true });
  const dataFile = path.join(outputDir, `perf-mem-${pid}-${Date.now()}.data`);
  const result = await runRaw(
    executable,
    ["mem", "record", "-p", String(pid), "-o", dataFile, "--", "sleep", String(durationSecs)],
    options,
  );
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf mem record failed for PID ${pid}: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["perf mem needs sampling support; check CAP_PERFMON and paranoid level."],
    );
  }
  return { dataFile, durationMs: durationSecs * 1000 };
}

/** Run `perf mem report --stdio` on a perf.data file */
export async function runPerfMemReport(
  dataFile: string,
  options: RunPerfOptions = {},
): Promise<CommandResult> {
  const executable = await ensurePerfAvailable(options);
  const result = await runRaw(
    executable,
    ["mem", "report", "-i", dataFile, "--stdio"],
    options,
  );
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf mem report failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Verify the perf.data file is readable and complete."],
    );
  }
  return result;
}

/** Run `perf sched record -p <pid>` for one measurement window */
export async function runPerfSchedRecord(
  pid: number,
  options: RunPerfOptions & { durationMs?: number } = {},
): Promise<{ dataFile: string; durationMs: number }> {
  const executable = await ensurePerfAvailable(options);
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const outputDir = options.outputDir ?? os.tmpdir();
  await fs.mkdir(outputDir, { recursive: true });
  const dataFile = path.join(outputDir, `perf-sched-${pid}-${Date.now()}.data`);
  const result = await runRaw(
    executable,
    ["sched", "record", "-p", String(pid), "-o", dataFile, "--", "sleep", String(durationSecs)],
    options,
  );
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf sched record failed for PID ${pid}: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["perf sched needs sched_switch tracing; run as root or with CAP_PERFMON."],
    );
  }
  return { dataFile, durationMs: durationSecs * 1000 };
}

/** Run `perf sched report --stdio` on a perf.data file */
export async function runPerfSchedReport(
  dataFile: string,
  options: RunPerfOptions = {},
): Promise<CommandResult> {
  const executable = await ensurePerfAvailable(options);
  const result = await runRaw(
    executable,
    ["sched", "report", "-i", dataFile, "--stdio"],
    options,
  );
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf sched report failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Verify the perf.data file was recorded with `perf sched record`."],
    );
  }
  return result;
}

/** Run `perf annotate --stdio` (source lines included by default) */
export async function runPerfAnnotate(
  dataFile: string,
  options: RunPerfOptions & { symbol?: string; source?: boolean } = {},
): Promise<CommandResult> {
  const executable = await ensurePerfAvailable(options);
  const args = ["annotate", "-i", dataFile, "--stdio"];
  if (options.source !== false) {
    args.push("-l");
  }
  if (options.symbol !== undefined && options.symbol.trim() !== "") {
    args.push("--symbol", options.symbol.trim());
  }
  const result = await runRaw(executable, args, options);
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf annotate failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      [
        "Verify the perf.data file is readable.",
        "Rebuild the target with debug info so symbols and source lines resolve.",
      ],
    );
  }
  return result;
}

/** Run `perf script -i <dataFile>` to dump per-sample events */
export async function runPerfScript(
  dataFile: string,
  options: RunPerfOptions = {},
): Promise<CommandResult> {
  const executable = await ensurePerfAvailable(options);
  const result = await runRaw(executable, ["script", "-i", dataFile], options);
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf script failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Verify the perf.data file contains samples with call graphs."],
    );
  }
  return result;
}

/** Run `perf trace -p <pid>` for one syscall timeline window */
export async function runPerfTrace(
  pid: number,
  options: RunPerfOptions & { durationMs?: number } = {},
): Promise<CommandResult> {
  const executable = await ensurePerfAvailable(options);
  const durationSecs = Math.max(
    1,
    Math.round((options.durationMs ?? 5000) / 1000),
  );
  const result = await runRaw(
    executable,
    ["trace", "-p", String(pid), "--", "sleep", String(durationSecs)],
    options,
  );
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `perf trace failed for PID ${pid}: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      [
        "perf trace needs tracefs mounted at /sys/kernel/tracing.",
        "Run as root or with CAP_PERFMON.",
      ],
    );
  }
  return result;
}
