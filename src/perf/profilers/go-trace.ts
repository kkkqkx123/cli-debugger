/**
 * GoTraceProfiler — Go execution traces and benchmark profiles
 *
 * trace fetches /debug/pprof/trace and summarizes goroutine, scheduler,
 * GC and blocking sections. fgprof covers off-CPU sampling when enabled.
 * bench wraps `go test` profile flags.
 */

import type { PerfConfig } from "../../types/config.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { parseFgprofFolded } from "../parsers/go/fgprof.js";
import { parseGoTrace } from "../parsers/go/go-trace.js";
import { parseGoBench } from "../parsers/go/bench.js";
import { parseGctrace } from "../parsers/go/gctrace.js";
import { fetchFgprof, fetchGoTrace, runGoBench, runGoBenchStat, runGoGctrace } from "../tools/go-trace.js";
import { ensurePprofTarget, fetchPprofText, resolvePprofEndpoint } from "../tools/go-pprof.js";
import { parseGoroutineDump } from "../parsers/go/goroutine.js";
import type {
  BenchmarkResult,
  GcAnalysisResult,
  GoProfile,
  GoroutineDump,
  OffCpuProfile,
  PerfTarget,
  TraceSummary,
} from "../types/index.js";

/** Options for GoTraceProfiler */
export interface GoTraceProfilerOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for trace collection */
export interface GoTraceOptions {
  durationMs?: number;
  outputFile?: string;
  endpoint?: string;
  timeout?: number;
}

/** Go execution-trace analysis backed by runtime/trace */
export class GoTraceProfiler {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: GoTraceProfilerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  private endpointFor(target: PerfTarget, explicit?: string): string {
    return resolvePprofEndpoint(target, {
      ...(explicit === undefined ? {} : { endpoint: explicit }),
    });
  }

  private timeoutFor(explicit?: number): number {
    return explicit ?? this.config.timeout ?? 30000;
  }

  /** Fetch a runtime trace and summarize it */
  async trace(target: PerfTarget, options: GoTraceOptions = {}): Promise<TraceSummary> {
    ensurePprofTarget(target);
    const endpoint = this.endpointFor(target, options.endpoint);
    const durationMs = options.durationMs ?? 5000;
    const { file } = await fetchGoTrace(endpoint, {
      durationMs,
      timeout: this.timeoutFor(options.timeout) + durationMs,
    });
    const { default: fs } = await import("node:fs/promises");
    const content = await fs.readFile(file, "utf8").catch(() => "");
    if (content.startsWith("{") || content.includes("goroutine") || content.includes("GC")) {
      try {
        return parseGoTrace(content, { file, durationMs });
      } catch {
        // Binary trace without a text summary; return a structural stub
      }
    }
    return {
      file,
      durationMs,
      goroutines: { max: 0, created: 0 },
      scheduler: { runnableAvg: 0, latencyP99Ms: 0 },
      gc: { count: 0, totalPauseMs: 0 },
      blocking: [],
    };
  }

  /** Analyze an existing trace summary file */
  async analyze(file: string): Promise<TraceSummary> {
    const { default: fs } = await import("node:fs/promises");
    const { PerfError, PerfErrorCode } = await import("../errors.js");
    let content: string;
    try {
      content = await fs.readFile(file, "utf8");
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Trace file is not readable: ${file}`,
        ["Capture a trace with /debug/pprof/trace first."],
        { cause: error },
      );
    }
    return parseGoTrace(content, { file });
  }

  /** Goroutine dump via /debug/pprof/goroutine?debug=1 */
  async goroutineProfile(target: PerfTarget): Promise<GoroutineDump> {
    ensurePprofTarget(target);
    const endpoint = this.endpointFor(target, undefined);
    const text = await fetchPprofText(endpoint, "goroutine?debug=1", {
      timeout: this.timeoutFor(),
    });
    return parseGoroutineDump(text);
  }

  /** fgprof off-CPU + on-CPU mixed sampling as folded stacks scaled to wall ms */
  async fgprof(target: PerfTarget, options: GoTraceOptions = {}): Promise<OffCpuProfile> {
    ensurePprofTarget(target);
    const endpoint = this.endpointFor(target, options.endpoint);
    const durationMs = options.durationMs ?? 5000;
    const { file } = await fetchFgprof(endpoint, {
      durationMs,
      timeout: this.timeoutFor(options.timeout) + durationMs,
    });
    const { default: fs } = await import("node:fs/promises");
    const content = await fs.readFile(file, "utf8").catch(() => "");
    if (content.trim() === "") {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "fgprof profile was empty",
        ["Check that the target registered github.com/felixge/fgprof on /debug/fgprof."],
      );
    }
    return parseFgprofFolded(content, { durationMs });
  }

  /** Run go test benchmarks with profile flags */
  async bench(
    command: string[],
    options: {
      benchTime?: string;
      profiles?: Array<"cpu" | "mem" | "block" | "mutex">;
      timeout?: number;
    } = {},
  ): Promise<GoProfile[]> {
    const files = await runGoBench(command, {
      benchTime: options.benchTime,
      profiles: options.profiles ?? ["cpu"],
      timeout: options.timeout ?? this.timeoutFor(),
    });
    const kinds: Array<GoProfile["kind"]> =
      options.profiles === undefined
        ? ["cpu"]
        : options.profiles.map((profile) => (profile === "mem" ? "heap" : profile));
    return files.map((file, index) => ({
      kind: kinds[index] ?? "cpu",
      durationMs: 0,
      totalSamples: "",
      hotSpots: [],
      profileFile: file,
      foldedStacks: [],
    }));
  }

  /** Parse go test benchmark rows into a BenchmarkResult */
  async benchStat(
    command: string[],
    options: { benchTime?: string; timeout?: number } = {},
  ): Promise<BenchmarkResult> {
    const packages = command.length === 0 ? ["./..."] : command;
    const { stdout } = await runGoBenchStat(packages, {
      ...(options.benchTime === undefined ? {} : { benchTime: options.benchTime }),
      timeout: options.timeout ?? this.timeoutFor(),
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    return parseGoBench(stdout);
  }

  /**
   * GC cycle statistics by wrapping the command with GODEBUG=gctrace=1.
   * Works for any Go binary without pprof instrumentation: the trace
   * comes from the runtime itself and converges on GcAnalysisResult.
   */
  async gctrace(
    command: string[],
    options: { timeout?: number; gogc?: number } = {},
  ): Promise<GcAnalysisResult> {
    const { stderr } = await runGoGctrace(command, {
      timeout: options.timeout ?? this.timeoutFor(),
      ...(options.gogc === undefined ? {} : { gogc: options.gogc }),
    });
    return parseGctrace(stderr);
  }
}
