/**
 * valgrind toolchain helpers (memcheck / callgrind / cachegrind /
 * massif / helgrind / drd) plus heaptrack and gperftools wrappers.
 *
 * valgrind tools wrap the program launch, so they operate on commands
 * rather than live PIDs. Attach-style sampling stays in tools/perf.ts.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { CommandResult } from "../types/index.js";

/** Options for valgrind-family invocations */
export interface RunValgrindOptions {
  timeout?: number;
  maxOutputBytes?: number;
  toolPaths?: Record<string, string>;
  outputFile?: string;
  runner?: ExternalCommandRunner;
}

/** Locate a valgrind-family executable */
export function resolveValgrindExecutable(
  name: string,
  options: RunValgrindOptions = {},
): string | undefined {
  return resolveExecutable(name, {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

/** Ensure the executable exists, otherwise throw a guided error */
export function ensureExecutable(
  name: string,
  options: RunValgrindOptions = {},
): string {
  const executable = resolveValgrindExecutable(name, options);
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      `Executable '${name}' was not found`,
      [
        `Install '${name}' and make sure it is on PATH.`,
        `Set plugins.perf.toolPaths["${name}"] explicitly.`,
      ],
    );
  }
  return executable;
}

async function runWrapped(
  tool: string,
  toolArgs: string[],
  command: string[],
  options: RunValgrindOptions,
): Promise<CommandResult> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `${tool} requires a command to wrap`,
      ["Pass the program and its arguments explicitly."],
    );
  }
  const executable = ensureExecutable(
    tool === "heaptrack" ? "heaptrack" : "valgrind",
    options,
  );
  const runner = options.runner ?? new LocalCommandRunner();
  try {
    return await runner.run(executable, [...toolArgs, ...command], {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: options.maxOutputBytes }),
      rawArgs: true,
    });
  } catch (error) {
    if (error instanceof PerfError) {
      throw error;
    }
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `Failed to run ${tool}: ${(error as Error).message}`,
      ["Verify the wrapped program runs standalone first."],
      { cause: error },
    );
  }
}

/** Run `valgrind --tool=massif` and return the massif output file */
export async function runMassif(
  command: string[],
  options: RunValgrindOptions = {},
): Promise<{ file: string; result: CommandResult }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "massif-"));
  const file = options.outputFile ?? path.join(dir, "massif.out");
  const result = await runWrapped(
    "valgrind",
    ["--tool=massif", `--massif-out-file=${file}`],
    command,
    options,
  );
  return { file, result };
}

/** Run `valgrind --tool=callgrind` and return the callgrind file */
export async function runCallgrind(
  command: string[],
  options: RunValgrindOptions = {},
): Promise<{ file: string; result: CommandResult }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "callgrind-"));
  const file = options.outputFile ?? path.join(dir, "callgrind.out");
  const result = await runWrapped(
    "valgrind",
    ["--tool=callgrind", `--callgrind-out-file=${file}`],
    command,
    options,
  );
  return { file, result };
}

/** Run `valgrind --tool=cachegrind` and return the cachegrind file */
export async function runCachegrind(
  command: string[],
  options: RunValgrindOptions = {},
): Promise<{ file: string; result: CommandResult }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cachegrind-"));
  const file = options.outputFile ?? path.join(dir, "cachegrind.out");
  const result = await runWrapped(
    "valgrind",
    ["--tool=cachegrind", `--cachegrind-out-file=${file}`],
    command,
    options,
  );
  return { file, result };
}

/** Run `valgrind --tool=helgrind` (or drd) and return stderr text */
export async function runHelgrind(
  command: string[],
  options: RunValgrindOptions & { variant?: "helgrind" | "drd" } = {},
): Promise<CommandResult> {
  return runWrapped(
    "valgrind",
    [`--tool=${options.variant ?? "helgrind"}`],
    command,
    options,
  );
}

/** Run `valgrind --tool=memcheck` and return stderr text */
export async function runMemcheck(
  command: string[],
  options: RunValgrindOptions = {},
): Promise<CommandResult> {
  return runWrapped(
    "valgrind",
    ["--tool=memcheck", "--leak-check=full"],
    command,
    options,
  );
}

/** Run `heaptrack <command>` and return the data file */
export async function runHeaptrack(
  command: string[],
  options: RunValgrindOptions = {},
): Promise<{ file: string; result: CommandResult }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "heaptrack requires a command to wrap",
      ["Pass the program and its arguments explicitly."],
    );
  }
  const executable = ensureExecutable("heaptrack", options);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "heaptrack-"));
  const file = options.outputFile ?? path.join(dir, "heaptrack.dat");
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(
    executable,
    ["-o", file, ...command],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    },
  );
  return { file, result };
}
