/**
 * PythonProfiler — py-spy and cProfile analysis
 *
 * py-spy attaches to a running interpreter without code changes; cProfile
 * wraps the program launch and needs no attach privileges. Both paths
 * converge on PythonProfile with folded stacks for flame graphs.
 */

import { spawn } from "node:child_process";
import type { PerfConfig } from "../../types/config.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { readArtifactText } from "../store/artifacts.js";
import { parseMemrayJson } from "../parsers/python/memray.js";
import { parsePstats } from "../parsers/python/pstats.js";
import { parsePySpyDump } from "../parsers/python/pystack.js";
import { parseTracemallocSnapshot } from "../parsers/python/tracemalloc.js";
import { parsePythonGcStats } from "../parsers/python/gc-stats.js";
import {
  checkPySpyAttach,
  ensurePythonTarget,
  resolvePythonInterpreter,
  runCProfileCapture,
  runMemray,
  runPySpy,
  runPythonGc,
  runTracemalloc,
} from "../tools/python.js";
import type { AsyncCommandHandle } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type {
  GcAnalysisResult,
  HistogramResult,
  MemoryProfile,
  MemoryTrace,
  PerfTarget,
  PyStackTrace,
  PythonProfile,
} from "../types/index.js";

/** Options for PythonProfiler */
export interface PythonProfilerOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for py-spy dump */
export interface PyDumpOptions {
  timeout?: number;
}

/** Options for py-spy top */
export interface PyTopOptions {
  intervalMs?: number;
}

/** Options for py-spy record */
export interface PyRecordOptions {
  durationMs?: number;
  outputFile?: string;
  timeout?: number;
}

/** Options for cProfile runs */
export interface CProfileOptions {
  top?: number;
  timeout?: number;
  pythonPath?: string;
}

/** Python performance analysis backed by py-spy and cProfile */
export class PythonProfiler {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: PythonProfilerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  /** Check py-spy attach availability including ptrace permissions */
  async checkPySpy(): Promise<{
    available: boolean;
    reason?: string;
    suggestions: string[];
  }> {
    return checkPySpyAttach();
  }

  /** Stack dump of a running interpreter, similar to jstack */
  async dump(
    target: PerfTarget,
    options: PyDumpOptions = {},
  ): Promise<PyStackTrace[]> {
    ensurePythonTarget(target);
    const result = await runPySpy(["dump", "--pid", String(target.pid)], {
      timeout: options.timeout ?? this.config.timeout ?? 30000,
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
    });
    return parsePySpyDump(
      result.stdout.length > 0 ? result.stdout : result.stderr,
    );
  }

  /** Live sampling view; returns a cancellable handle */
  async top(
    target: PerfTarget,
    _options: PyTopOptions = {},
  ): Promise<AsyncCommandHandle> {
    ensurePythonTarget(target);
    const { LocalCommandRunner } = await import("../runners/runner.js");
    const { resolvePySpy } = await import("../tools/python.js");
    const executable = resolvePySpy({
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'py-spy' was not found",
        ["Install py-spy (pip install py-spy) and make sure it is on PATH."],
      );
    }
    const runner = this.runner ?? new LocalCommandRunner();
    return runner.runAsync(executable, ["top", "--pid", String(target.pid)], {
      timeout: this.config.timeout ?? 30000,
    });
  }

  /** Sampled CPU profile producing folded stacks */
  async record(
    target: PerfTarget,
    options: PyRecordOptions = {},
  ): Promise<PythonProfile> {
    ensurePythonTarget(target);
    const durationSecs = Math.max(
      1,
      Math.round((options.durationMs ?? 8000) / 1000),
    );
    const outputFile =
      options.outputFile ??
      `/tmp/py-spy-${target.pid}-${Date.now()}.speedscope.json`;
    await runPySpy(
      [
        "record",
        "--pid",
        String(target.pid),
        "--duration",
        String(durationSecs),
        "--format",
        "speedscope",
        "--output",
        outputFile,
      ],
      {
        timeout:
          (options.timeout ?? this.config.timeout ?? 30000) +
          durationSecs * 1000,
        ...(this.config.toolPaths === undefined
          ? {}
          : { toolPaths: this.config.toolPaths }),
        ...(this.runner === undefined ? {} : { runner: this.runner }),
      },
    );
    const durationMs = durationSecs * 1000;
    let content: string;
    try {
      content = await readArtifactText(this.runner, outputFile);
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        `py-spy record produced no speedscope file: ${outputFile}`,
        ["Verify the target process was running for the full duration."],
        { cause: error },
      );
    }
    let parsed: { foldedStacks: string[]; hotSpots: Array<{ symbol: string; percentage: number }> };
    try {
      const { parseSpeedscope } = await import("../parsers/common/speedscope.js");
      parsed = parseSpeedscope(content);
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "Failed to parse py-spy speedscope output",
        ["Retry sampling with a longer duration on a busy process."],
        { cause: error },
      );
    }
    if (parsed.foldedStacks.length === 0) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "py-spy record contained no samples",
        ["Retry sampling with a longer duration on a busy process."],
      );
    }
    return {
      tool: "py-spy",
      durationMs,
      hotSpots: parsed.hotSpots.map((entry) => ({
        function: entry.symbol,
        totalMs: (entry.percentage / 100) * durationMs,
        percentage: entry.percentage,
      })),
      foldedStacks: parsed.foldedStacks,
    };
  }

  /** Run a command under cProfile and parse the pstats table */
  async runCProfile(
    command: string[],
    options: CProfileOptions = {},
  ): Promise<PythonProfile> {
    if (command.length === 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "cProfile requires a command to run",
        ["Pass the Python script and its arguments explicitly."],
      );
    }
    const python = resolvePythonInterpreter(undefined, {
      ...(options.pythonPath === undefined &&
      this.config.toolPaths?.["python"] === undefined
        ? {}
        : {
            pythonPath: options.pythonPath ?? this.config.toolPaths?.["python"],
          }),
    });
    void python;
    const interpreter =
      options.pythonPath ??
      this.config.toolPaths?.["python"] ??
      this.config.toolPaths?.["python3"] ??
      "python3";
    const { file } = await runCProfileCapture(command, {
      timeout: options.timeout ?? this.config.timeout ?? 60000,
      pythonPath: interpreter,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const text = await this.renderPstats(file, interpreter);
    return parsePstats(text, {
      ...(options.top === undefined ? {} : { top: options.top }),
    });
  }

  /** Low-overhead sampling via pyinstrument (wraps the program launch) */
  async pyinstrument(
    command: string[],
    options: { timeout?: number } = {},
  ): Promise<PythonProfile> {
    const { runPythonWrapper } = await import("../tools/python.js");
    const result = await runPythonWrapper("pyinstrument", command, {
      timeout: options.timeout ?? this.config.timeout ?? 120000,
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
    });
    const folded = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes(";"))
      .slice(0, 100);
    return {
      tool: "py-spy",
      durationMs: 0,
      hotSpots: [],
      foldedStacks: folded,
    };
  }

  /** CPU+memory画像 via scalene (wraps the program launch) */
  async scalene(
    command: string[],
    options: { timeout?: number } = {},
  ): Promise<{ stdout: string; stderr: string }> {
    const { runPythonWrapper } = await import("../tools/python.js");
    const result = await runPythonWrapper("scalene", command, {
      timeout: options.timeout ?? this.config.timeout ?? 120000,
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
    });
    return { stdout: result.stdout, stderr: result.stderr };
  }

  /** Line-level hotspots via line_profiler (kernprof, wraps the launch) */
  async lineProfile(
    command: string[],
    options: { timeout?: number } = {},
  ): Promise<string> {
    const { runPythonWrapper } = await import("../tools/python.js");
    const profiled = await runPythonWrapper("kernprof", command, {
      timeout: options.timeout ?? this.config.timeout ?? 120000,
      extraArgs: ["-l", "-v"],
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
    });
    return `${profiled.stdout}\n${profiled.stderr}`.trim();
  }

  /** Timeline visualization via viztracer (wraps the program launch) */
  async viztracer(
    command: string[],
    options: { timeout?: number; outputFile?: string } = {},
  ): Promise<{ file: string }> {
    const { runPythonWrapper } = await import("../tools/python.js");
    const outputFile = options.outputFile ?? `/tmp/viztracer-${Date.now()}.json`;
    await runPythonWrapper("viztracer", command, {
      timeout: options.timeout ?? this.config.timeout ?? 120000,
      extraArgs: ["-o", outputFile],
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    return { file: outputFile };
  }

  /** Object-level allocation profile via memray (wraps the program launch) */
  async memray(
    command: string[],
    options: { timeout?: number; outputFile?: string } = {},
  ): Promise<MemoryProfile> {
    const { jsonFile } = await runMemray(command, {
      timeout: options.timeout ?? this.config.timeout ?? 120000,
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
    });
    const content = await readArtifactText(this.runner, jsonFile);
    return parseMemrayJson(content, { file: jsonFile });
  }

  /**
   * Allocation snapshot via stdlib tracemalloc. The wrapper runs the
   * target under `python -X tracemalloc` and dumps a snapshot at exit.
   */
  async tracemalloc(
    command: string[],
    options: { timeout?: number } = {},
  ): Promise<MemoryTrace> {
    const { stderr } = await runTracemalloc(command, {
      timeout: options.timeout ?? this.config.timeout ?? 120000,
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    return parseTracemallocSnapshot(stderr);
  }

  /**
   * Generation counters and a live-object census via the stdlib gc module.
   * The wrapper runs the target with an injected snippet that dumps
   * `gc.get_stats()` plus object-type counts at exit.
   */
  async gcStats(
    command: string[],
    options: { timeout?: number } = {},
  ): Promise<GcAnalysisResult> {
    const { stderr } = await runPythonGc(command, {
      timeout: options.timeout ?? this.config.timeout ?? 120000,
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    return parsePythonGcStats(stderr);
  }

  /**
   * Object-level memory statistics via objgraph/pympler.
   * Both need in-process instrumentation, so this runs a snippet that
   * imports objgraph when available and reports the top growing types.
   */
  async objects(_target?: PerfTarget): Promise<HistogramResult> {
    throw new PerfError(
      PerfErrorCode.NotImplemented,
      "Python object statistics require in-process objgraph/pympler instrumentation",
      [
        "Add `import objgraph; objgraph.show_growth()` at the leak site.",
        "Use tracemalloc snapshots for allocation-site tracking instead.",
      ],
    );
  }

  private async renderPstats(file: string, python: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const child = spawn(
        python,
        [
          "-c",
          `import pstats; pstats.Stats(${JSON.stringify(file)}).sort_stats("cumulative").print_stats(50)`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error: Error) => {
        reject(
          new PerfError(
            PerfErrorCode.CommandFailed,
            `Failed to render pstats: ${error.message}`,
            ["Check that the Python interpreter is available."],
            { cause: error },
          ),
        );
      });
      child.on("close", (code: number | null) => {
        if (code !== 0) {
          reject(
            new PerfError(
              PerfErrorCode.CommandFailed,
              `pstats rendering failed${stderr.trim() === "" ? "" : `: ${stderr.trim().split("\n").slice(0, 3).join(" ")}`}`,
              ["Check that the profile file is valid."],
            ),
          );
          return;
        }
        resolve(stdout);
      });
    });
  }
}
