/**
 * async-profiler helpers (cpu / wall / alloc / lock)
 *
 * async-profiler is a user-supplied native agent (asprof). It emits
 * collapsed stacks directly usable as CpuProfile.foldedStacks, plus
 * allocation and lock views consumed by memory and lock analysis.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveExecutable } from "../runners/executable.js";
import { readArtifactText } from "../store/artifacts.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { PerfTarget } from "../types/index.js";

/** async-profiler sampling events */
export type AsyncProfilerEvent = "cpu" | "wall" | "alloc" | "lock";

/** Options for async-profiler runs */
export interface RunAsyncProfilerOptions {
  timeout?: number;
  maxOutputBytes?: number;
  toolPaths?: Record<string, string>;
  outputDir?: string;
  outputFile?: string;
  runner?: ExternalCommandRunner;
}

/** Locate the async-profiler launcher (asprof) */
export function resolveAsyncProfiler(
  options: RunAsyncProfilerOptions = {},
): string | undefined {
  return resolveExecutable("asprof", {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

/** Ensure async-profiler is installed */
export function ensureAsyncProfiler(options: RunAsyncProfilerOptions = {}): string {
  const executable = resolveAsyncProfiler(options);
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'asprof' was not found",
      [
        "Download async-profiler and set plugins.perf.toolPaths[\"async-profiler\"].",
        "Wall mode needs perf_event or itimer support on the target host.",
      ],
    );
  }
  return executable;
}

/** Run async-profiler and return the collapsed-stacks output file */
export async function runAsyncProfiler(
  target: PerfTarget,
  event: AsyncProfilerEvent,
  options: RunAsyncProfilerOptions & { durationMs?: number } = {},
): Promise<{ file: string; stdout: string; durationMs: number }> {
  if (target.runtime !== "jvm" && target.runtime !== "unknown") {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `async-profiler requires a JVM target (runtime: ${target.runtime})`,
      ["Use perf or the matching language profiler instead."],
    );
  }
  const executable = ensureAsyncProfiler(options);
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const runner = options.runner ?? new LocalCommandRunner();
  const outputDir = options.outputDir ?? os.tmpdir();
  if (runner instanceof LocalCommandRunner) {
    await fs.mkdir(outputDir, { recursive: true });
  } else {
    // The output directory lives on the target host; create it remotely.
    await runner.run("mkdir", ["-p", outputDir], { timeout: 10000 }).catch(() => undefined);
  }
  const file =
    options.outputFile ??
    path.join(outputDir, `asprof-${event}-${target.pid}-${Date.now()}.collapsed`);
  const result = await runner.run(
    executable,
    [
      "-d",
      String(durationSecs),
      "-e",
      event,
      "-o",
      "collapsed",
      "-f",
      file,
      String(target.pid),
    ],
    {
      ...(options.timeout === undefined
        ? { timeout: (durationSecs + 30) * 1000 }
        : { timeout: options.timeout }),
      ...(options.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: options.maxOutputBytes }),
      rawArgs: true,
    },
  );
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `async-profiler failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Check perf_event permissions and that the target JVM is running."],
    );
  }
  return { file, stdout: result.stdout, durationMs: durationSecs * 1000 };
}

/**
 * Read a collapsed-stacks file into lines.
 * When a runner is supplied the file is pulled from the target host.
 */
export async function readCollapsedFile(
  file: string,
  runner?: ExternalCommandRunner,
): Promise<string[]> {
  try {
    const content = await readArtifactText(runner, file);
    return content
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Collapsed output file is not readable: ${file}`,
      ["Verify async-profiler wrote its output file."],
      { cause: error },
    );
  }
}
