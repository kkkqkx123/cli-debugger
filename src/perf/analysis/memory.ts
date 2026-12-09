/**
 * MemoryAnalyzer — native memory analysis
 *
 * Backs `runtime === "native"` targets with valgrind massif (heap curve),
 * heaptrack (lightweight allocation tracing), gperftools heap profiler
 * and memcheck summaries. JVM/Python/Node/Go memory stays in their own
 * profilers; this class is the native counterpart of HeapAnalyzer.
 */

import type { PerfConfig } from "../../types/config.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { readArtifactText } from "../artifacts.js";
import { resolveExecutable } from "../runners/executable.js";
import { parseHeaptrack } from "../parsers/native/heaptrack.js";
import { parseMassif } from "../parsers/native/massif.js";
import { parsePprofTop } from "../parsers/go/pprof.js";
import { runHeaptrack, runMassif, runMemcheck } from "../tools/valgrind.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { MemoryProfile, PerfTarget } from "../types/index.js";

/** Options for MemoryAnalyzer */
export interface MemoryAnalyzerOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for massif collection */
export interface MassifOptions {
  timeout?: number;
  outputFile?: string;
}

/** Native memory analysis backed by valgrind / heaptrack / gperftools */
export class MemoryAnalyzer {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: MemoryAnalyzerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  private toolPaths(): Record<string, string> | undefined {
    return this.config.toolPaths;
  }

  private timeoutFor(explicit?: number): number {
    return explicit ?? this.config.timeout ?? 120000;
  }

  /** Heap curve and peak via valgrind massif (wraps the program launch) */
  async massif(command: string[], options: MassifOptions = {}): Promise<MemoryProfile> {
    const { file } = await runMassif(command, {
      timeout: this.timeoutFor(options.timeout),
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const content = await readArtifactText(this.runner, file).catch((error: unknown) => {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        `massif output is not readable: ${file}`,
        ["Verify valgrind massif completed successfully."],
        { cause: error },
      );
    });
    return parseMassif(content);
  }

  /** Lightweight allocation tracing via heaptrack (wraps the program launch) */
  async heaptrack(
    command: string[],
    options: { timeout?: number; outputFile?: string } = {},
  ): Promise<MemoryProfile> {
    const { file } = await runHeaptrack(command, {
      timeout: this.timeoutFor(options.timeout),
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const { LocalCommandRunner } = await import("../runners/runner.js");
    const printer =
      resolveExecutable("heaptrack_print", {
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
        ...(this.runner === undefined ? {} : { runner: this.runner }),
      }) ?? "heaptrack_print";
    const runner = this.runner ?? new LocalCommandRunner();
    const result = await runner.run(printer, [file], {
      timeout: this.timeoutFor(options.timeout),
      rawArgs: true,
    });
    if (result.exitCode !== 0) {
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        "heaptrack_print failed on the captured data",
        ["Verify heaptrack captured the program successfully."],
      );
    }
    return parseHeaptrack(result.stdout);
  }

  /** gperftools heap profile rendering from a .heap file */
  async gperftoolsHeap(
    target: PerfTarget,
    options: { profileFile?: string; top?: number; timeout?: number } = {},
  ): Promise<MemoryProfile> {
    if (options.profileFile === undefined) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "gperftools heap analysis requires a profile file",
        ["Capture with HEAPPROFILE and pass profileFile explicitly."],
      );
    }
    void target;
    const pprof =
      resolveExecutable("pprof", {
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
        ...(this.runner === undefined ? {} : { runner: this.runner }),
      }) ?? "pprof";
    const { LocalCommandRunner } = await import("../runners/runner.js");
    const runner = this.runner ?? new LocalCommandRunner();
    const result = await runner.run(
      pprof,
      ["--text", options.profileFile],
      { timeout: this.timeoutFor(options.timeout), rawArgs: true },
    );
    if (result.exitCode !== 0) {
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        "pprof failed on the heap profile",
        ["Verify the .heap file was produced by tcmalloc."],
      );
    }
    const parsed = parsePprofTop(result.stdout, {
      kind: "heap",
      durationMs: 0,
      profileFile: options.profileFile,
      top: options.top ?? 20,
    });
    return {
      tool: "gperftools",
      peakBytes: 0,
      topAllocs: parsed.hotSpots.slice(0, options.top ?? 20).map((entry) => ({
        location: entry.function,
        sizeBytes: 0,
        count: 0,
      })),
      timeline: [],
    };
  }

  /** memcheck error and leak summary (wraps the program launch) */
  async memcheck(
    command: string[],
    options: { timeout?: number } = {},
  ): Promise<{ errors: number; leaks: Array<{ sizeBytes: number; stack: string[] }> }> {
    const result = await runMemcheck(command, {
      timeout: this.timeoutFor(options.timeout),
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const text = `${result.stdout}\n${result.stderr}`;
    const summary = /ERROR SUMMARY:\s*(\d+)\s*errors?/i.exec(text);
    const errors = summary?.[1] === undefined ? 0 : Number.parseInt(summary[1], 10);
    const leaks: Array<{ sizeBytes: number; stack: string[] }> = [];
    const leakPattern = /([\d,]+)\s*bytes\s+in\s+([\d,]+)\s+blocks?.*?lost/i;
    let match: RegExpExecArray | null;
    const pattern = new RegExp(leakPattern.source, "gi");
    while ((match = pattern.exec(text)) !== null) {
      const sizeBytes = Number.parseInt((match[1] ?? "0").replace(/,/g, ""), 10);
      if (!Number.isNaN(sizeBytes) && sizeBytes > 0) {
        leaks.push({ sizeBytes, stack: [] });
      }
      if (leaks.length >= 20) {
        break;
      }
    }
    return { errors: Number.isNaN(errors) ? 0 : errors, leaks };
  }
}
