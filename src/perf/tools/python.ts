/**
 * Python profiling toolchain helpers
 *
 * Wraps py-spy attach sampling (dump / top / record), cProfile process
 * execution and ptrace capability detection. py-spy needs no code changes
 * in the target but requires ptrace permissions; cProfile works without
 * attach at the cost of wrapping the program launch.
 */

import fs from "node:fs/promises";
import { resolveExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { checkPtraceAttach } from "./ptrace.js";
import type { PerfTarget } from "../types/index.js";

/** Options for Python tool resolution */
export interface ResolvePythonOptions {
  toolPaths?: Record<string, string>;
  pythonPath?: string;
  runner?: ExternalCommandRunner;
}

/** Options for running py-spy */
export interface RunPySpyOptions {
  timeout?: number;
  maxOutputBytes?: number;
  toolPaths?: Record<string, string>;
  runner?: ExternalCommandRunner;
}

/** Fail when the target is not a Python process */
export function ensurePythonTarget(target: PerfTarget): void {
  if (target.remote === true && target.pid === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "Remote Python targets require local execution through the daemon",
      [
        "Run the analysis through the daemon on the target host.",
        "Use cProfile by wrapping the program launch instead.",
      ],
    );
  }
  if (target.runtime !== "python" && target.runtime !== "unknown") {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `Target ${target.pid} is not a Python process (runtime: ${target.runtime})`,
      [
        "Use the matching profiler for the target runtime.",
        "Resolve the target by PID so the runtime is detected.",
      ],
    );
  }
}

/** Locate the py-spy executable */
export function resolvePySpy(
  options: ResolvePythonOptions = {},
): string | undefined {
  return resolveExecutable("py-spy", {
    ...(options.toolPaths === undefined
      ? {}
      : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

/** Locate the Python interpreter for wrapped execution */
export function resolvePythonInterpreter(
  target?: PerfTarget,
  options: ResolvePythonOptions = {},
): string {
  if (options.pythonPath !== undefined && options.pythonPath.trim() !== "") {
    return options.pythonPath;
  }
  if (target?.pythonPath !== undefined && target.pythonPath.trim() !== "") {
    return target.pythonPath;
  }
  return "python3";
}

/**
 * Run a Python sampling/visualization wrapper tool.
 *
 * pyinstrument / scalene / line_profiler (kernprof) / viztracer all work
 * by wrapping the program launch, so they share one spawn path with
 * per-tool output flags. Execution still avoids a shell via spawn.
 */
export async function runPythonWrapper(
  tool: "pyinstrument" | "scalene" | "kernprof" | "viztracer",
  command: string[],
  options: { timeout?: number; maxOutputBytes?: number; toolPaths?: Record<string, string>; extraArgs?: string[]; runner?: ExternalCommandRunner } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string; durationMs: number }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `${tool} requires a command to wrap`,
      ["Pass the Python script and its arguments explicitly."],
    );
  }
  const executable = resolveExecutable(tool, {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      `Executable '${tool}' was not found`,
      [
        `Install '${tool}' (pip install ${tool === "kernprof" ? "line_profiler" : tool}) and make sure it is on PATH.`,
        `Set plugins.perf.toolPaths["${tool}"] explicitly.`,
      ],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  try {
    return await runner.run(executable, [...(options.extraArgs ?? []), ...command], {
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
      ["Verify the wrapped script runs standalone first."],
      { cause: error },
    );
  }
}

/** Check ptrace permissions for py-spy attach */
export async function checkPySpyAttach(): Promise<{
  available: boolean;
  reason?: string;
  suggestions: string[];
}> {
  if (resolvePySpy() === undefined) {
    return {
      available: false,
      reason: "Executable 'py-spy' was not found",
      suggestions: [
        "Install py-spy (pip install py-spy) and make sure it is on PATH.",
        'Set plugins.perf.toolPaths["py-spy"] explicitly.',
      ],
    };
  }
  // Scope 1 already denies attach to non-descendant targets; the shared
  // probe owns that rule so py-spy never promises attach it cannot do.
  const ptrace = await checkPtraceAttach({ tool: "py-spy" });
  if (!ptrace.available) {
    return {
      available: false,
      ...(ptrace.reason === undefined ? {} : { reason: ptrace.reason }),
      suggestions: ptrace.suggestions,
    };
  }
  return { available: true, suggestions: [] };
}

/** Run py-spy with the given arguments */
export async function runPySpy(
  args: string[],
  options: RunPySpyOptions = {},
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}> {
  const executable = resolvePySpy({
    ...(options.toolPaths === undefined
      ? {}
      : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'py-spy' was not found",
      [
        "Install py-spy (pip install py-spy) and make sure it is on PATH.",
        'Set plugins.perf.toolPaths["py-spy"] explicitly.',
      ],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  let result;
  try {
    result = await runner.run(executable, args, {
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
      `Failed to run py-spy: ${(error as Error).message}`,
      ["Verify the target process is still running."],
      { cause: error },
    );
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    const permission =
      /permission|ptrace|denied|cap_sys_ptrace|operation not permitted/i.test(
        `${result.stderr}\n${result.stdout}`,
      );
    throw new PerfError(
      permission ? PerfErrorCode.PermissionDenied : PerfErrorCode.AttachFailed,
      `py-spy failed${detail === "" ? "" : `: ${detail}`}`,
      permission
        ? [
            "Run with sudo or grant CAP_SYS_PTRACE to the py-spy process.",
            "In containers, ensure SYS_PTRACE capability and shared PID namespace.",
            "Use cProfile by wrapping the program launch instead.",
          ]
        : [
            "Verify the target process is still running and accessible.",
            "Check that the PID belongs to a Python interpreter.",
          ],
    );
  }
  return result;
}

/** Run a command under cProfile and return the raw pstats file path */
export async function runCProfileCapture(
  command: string[],
  options: { timeout?: number; pythonPath?: string; runner?: ExternalCommandRunner } = {},
): Promise<{ file: string; stderr: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "cProfile requires a command to run",
      ["Pass the Python script and its arguments explicitly."],
    );
  }
  const python = options.pythonPath ?? "python3";
  const runner = options.runner ?? new LocalCommandRunner();
  const profileFile = `/tmp/cprofile-${Date.now()}-${Math.floor(Math.random() * 1e6)}.prof`;
  // python -m cProfile accepts only script files or -m modules, not -c.
  // Materialize -c code into a temp script so callers can profile snippets.
  let effective = command;
  if (command[0] === "-c" && command[1] !== undefined) {
    const script = `/tmp/cprofile-src-${Date.now()}-${Math.floor(Math.random() * 1e6)}.py`;
    await fs.writeFile(script, command[1], "utf8");
    effective = [script, ...command.slice(2)];
  }
  const result = await runner.run(
    python,
    ["-m", "cProfile", "-o", profileFile, ...effective],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      // Script code and file paths may contain spaces or dashes;
      // execution still avoids a shell via spawn.
      rawArgs: true,
    },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `cProfile run failed${detail === "" ? "" : `: ${detail}`}`,
      ["Check that the script runs standalone first."],
    );
  }
  try {
    await fs.access(profileFile);
  } catch {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "cProfile did not produce a profile file",
      ["Check that the script completed successfully."],
    );
  }
  return { file: profileFile, stderr: result.stderr };
}
