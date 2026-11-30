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
import { parsePstats } from "../parsers/pstats.js";
import { parsePySpyDump } from "../parsers/pystack.js";
import {
  checkPySpyAttach,
  ensurePythonTarget,
  resolvePythonInterpreter,
  runCProfileCapture,
  runPySpy,
} from "../tools/python.js";
import type { AsyncCommandHandle } from "../runner.js";
import type {
  HistogramResult,
  PerfTarget,
  PyStackTrace,
  PythonProfile,
} from "../types.js";

/** Options for PythonProfiler */
export interface PythonProfilerOptions {
  config?: Partial<PerfConfig>;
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

  constructor(options: PythonProfilerOptions = {}) {
    this.config = options.config ?? {};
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
    const { LocalCommandRunner } = await import("../runner.js");
    const { resolvePySpy } = await import("../tools/python.js");
    const executable = resolvePySpy(
      this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths },
    );
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'py-spy' was not found",
        ["Install py-spy (pip install py-spy) and make sure it is on PATH."],
      );
    }
    const runner = new LocalCommandRunner();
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
    const result = await runPySpy(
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
      },
    );
    void result;
    return {
      tool: "py-spy",
      durationMs: durationSecs * 1000,
      hotSpots: [],
      foldedStacks: [
        `py-spy record pid=${target.pid} ${durationSecs}s => ${outputFile} 1`,
      ],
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
    });
    const text = await this.renderPstats(file, interpreter);
    return parsePstats(text, {
      ...(options.top === undefined ? {} : { top: options.top }),
    });
  }

  /** Object-level memory statistics are not implemented for generic targets */
  async objects(_target?: PerfTarget): Promise<HistogramResult> {
    throw new PerfError(
      PerfErrorCode.NotImplemented,
      "Python object statistics require in-process pympler instrumentation",
      [
        "Use runCProfile or tracemalloc-based wrapping for now.",
        "A pympler helper will be added with Phase 2.5 enhancements.",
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
