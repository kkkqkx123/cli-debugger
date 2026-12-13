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
 * pyinstrument / scalene / line_profiler (kernprof) / viztracer / memray
 * all work by wrapping the program launch, so they share one spawn path
 * with per-tool output flags. Execution still avoids a shell via spawn.
 */
export async function runPythonWrapper(
  tool: "pyinstrument" | "scalene" | "kernprof" | "viztracer" | "memray",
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

/** Options for memray / tracemalloc wrapped runs */
export interface PythonMemoryRunOptions {
  timeout?: number;
  toolPaths?: Record<string, string>;
  runner?: ExternalCommandRunner;
  /** Override the JSON output location (memray) or snapshot file (tracemalloc) */
  outputFile?: string;
}

/** Run a command under memray and emit the flamegraph JSON document */
export async function runMemray(
  command: string[],
  options: PythonMemoryRunOptions = {},
): Promise<{ binFile: string; jsonFile: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "memray requires a command to wrap",
      ["Pass the Python script and its arguments explicitly."],
    );
  }
  const executable = resolveExecutable("memray", {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'memray' was not found",
      [
        "Install memray with pip install memray and make sure it is on PATH.",
        'Set plugins.perf.toolPaths["memray"] explicitly.',
        "Use python.tracemalloc for a stdlib-only allocation snapshot.",
      ],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  const stamp = Date.now();
  const binFile = options.outputFile?.replace(/\.json$/, ".bin") ?? `/tmp/memray-${stamp}.bin`;
  const jsonFile = options.outputFile ?? binFile.replace(/\.bin$/, ".json");
  const run = await runner.run(executable, ["run", "-o", binFile, "--", ...command], {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    rawArgs: true,
  });
  if (run.exitCode !== 0) {
    const detail = run.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `memray run failed${detail === "" ? "" : `: ${detail}`}`,
      ["Check that the script runs standalone first.", "memray needs native build tools on Linux."],
    );
  }
  const flame = await runner.run(executable, ["flamegraph", "--json", jsonFile, binFile], {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    rawArgs: true,
  });
  if (flame.exitCode !== 0) {
    const detail = flame.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `memray flamegraph --json failed${detail === "" ? "" : `: ${detail}`}`,
      ["memray JSON shape varies across releases; keep the .bin artifact for inspection."],
    );
  }
  return { binFile, jsonFile };
}

// Injected as a single -c argument so remote runners need no extra files.
const TRACEMALLOC_WRAPPER = [
  "import sys, json, atexit, tracemalloc, runpy",
  "tracemalloc.start()",
  "args = sys.argv[1:]",
  "def _dump():",
  "    out = json.dumps({",
  "        'totalSizeBytes': tracemalloc.get_traced_memory()[0],",
  "        'peakBytes': tracemalloc.get_traced_memory()[1],",
  "        'topAllocs': [",
  "            {'location': '%s:%s' % (t.traceback[0].filename, t.traceback[0].lineno),",
  "             'sizeBytes': t.size, 'count': t.count}",
  "            for t in tracemalloc.take_snapshot().statistics('lineno')[:25]",
  "        ],",
  "    })",
  "    sys.stderr.write(out)",
  "atexit.register(_dump)",
  "try:",
  "    runpy.run_path(args[0], run_name='__main__')",
  "finally:",
  "    _dump()",
].join("\n");

/**
 * Run a command under `python -X tracemalloc` with an atexit snapshot
 * dump. The wrapper emits a JSON line on stderr; the caller parses it.
 */
export async function runTracemalloc(
  command: string[],
  options: PythonMemoryRunOptions = {},
): Promise<{ stderr: string; exitCode: number }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "tracemalloc requires a command to wrap",
      ["Pass the Python script and its arguments explicitly."],
    );
  }
  const python = resolvePythonInterpreter(undefined, {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  const runner = options.runner ?? new LocalCommandRunner();
  try {
    const result = await runner.run(python, ["-X", "tracemalloc", "-c", TRACEMALLOC_WRAPPER, ...command], {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    });
    return { stderr: result.stderr, exitCode: result.exitCode };
  } catch (error) {
    if (error instanceof PerfError) {
      throw error;
    }
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `Failed to run tracemalloc: ${(error as Error).message}`,
      ["Verify the wrapped script runs standalone first."],
      { cause: error },
    );
  }
}

// Injected as a single -c argument so remote runners need no extra files.
// One census pass over gc.get_objects() yields the total object count and
// the top type histogram in a single traversal; results are dumped once
// (the finally branch runs first, the atexit hook is a crash-only fallback).
const GC_STATS_SNIPPET = [
  "import sys, json, atexit, gc, runpy",
  "_dumped = False",
  "def _dump():",
  "    global _dumped",
  "    if _dumped:",
  "        return",
  "    _dumped = True",
  "    counts = {}",
  "    for obj in gc.get_objects():",
  "        key = type(obj).__name__",
  "        counts[key] = counts.get(key, 0) + 1",
  "    stats = gc.get_stats()",
  "    sys.stderr.write(json.dumps({",
  "        'generations': [",
  "            {'collections': s['collections'], 'collected': s['collected'],",
  "             'uncollectable': s['uncollectable']} for s in stats",
  "        ],",
  "        'counts': list(gc.get_count()),",
  "        'thresholds': list(gc.get_threshold()),",
  "        'totalObjects': sum(counts.values()),",
  "        'topTypes': [",
  "            {'type': key, 'count': value}",
  "            for key, value in sorted(counts.items(), key=lambda kv: -kv[1])[:10]",
  "        ],",
  "    }))",
  "atexit.register(_dump)",
  "args = sys.argv[1:]",
  "try:",
  "    runpy.run_path(args[0], run_name='__main__')",
  "finally:",
  "    _dump()",
].join("\n");

/** Options for the python.gc wrapped run */
export interface PythonGcRunOptions {
  timeout?: number;
  toolPaths?: Record<string, string>;
  runner?: ExternalCommandRunner;
}

/**
 * Run a command under the injected GC statistics snippet. The wrapper
 * dumps generation counters plus a live-object census as one JSON line
 * on stderr; the caller parses it with parsePythonGcStats.
 */
export async function runPythonGc(
  command: string[],
  options: PythonGcRunOptions = {},
): Promise<{ stderr: string; exitCode: number }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "python.gc requires a command to wrap",
      ["Pass the Python script and its arguments explicitly."],
    );
  }
  const python = resolvePythonInterpreter(undefined, {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  const runner = options.runner ?? new LocalCommandRunner();
  try {
    const result = await runner.run(python, ["-c", GC_STATS_SNIPPET, ...command], {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    });
    return { stderr: result.stderr, exitCode: result.exitCode };
  } catch (error) {
    if (error instanceof PerfError) {
      throw error;
    }
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `Failed to run python.gc: ${(error as Error).message}`,
      ["Verify the wrapped script runs standalone first."],
      { cause: error },
    );
  }
}
