/**
 * DotnetProfiler — .NET runtime diagnostics
 *
 * dotnet-trace supplies EventPipe CPU profiles rendered as speedscope,
 * dotnet-counters supplies GC and runtime metrics, and dotnet-dump + SOS
 * supplies object histograms and thread dumps. dotnet-monitor is used as
 * an HTTP fallback for remote and containerized targets.
 */

import type { PerfConfig } from "../../types/config.js";
import { readArtifactText, removeArtifact } from "../store/artifacts.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { resolveExecutable } from "../runners/executable.js";
import {
  parseDotnetCounters,
  dotnetCountersToGc,
} from "../parsers/dotnet/dotnet-counters.js";
import { parseDotnetMonitorMetrics } from "../parsers/dotnet/dotnet-monitor-metrics.js";
import { parseSosHistogram } from "../parsers/dotnet/sos-histo.js";
import { parseSosThreads } from "../parsers/dotnet/sos-threads.js";
import { parseSpeedscope } from "../parsers/common/speedscope.js";
import {
  analyzeDotnetDump,
  collectDotnetCounters,
  collectDotnetDump,
  collectDotnetGcDump,
  collectDotnetTrace,
  ensureDotnetTarget,
  probeDotnetMonitor,
} from "../tools/dotnet.js";
import type {
  BenchmarkResult,
  CpuProfile,
  GcAnalysisResult,
  HistogramResult,
  MemoryProfile,
  PerfTarget,
  ThreadDump,
} from "../types/index.js";

/** Options for DotnetProfiler */
export interface DotnetProfilerOptions {
  config?: Partial<PerfConfig>;
  /** Command runner override for daemon / SSH execution */
  runner?: ExternalCommandRunner;
}

/** DotnetProfiler facade */
export class DotnetProfiler {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: DotnetProfilerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  private toolOptions(): {
    timeout?: number;
    toolPaths?: Record<string, string>;
    runner?: ExternalCommandRunner;
  } {
    return {
      ...(this.config.timeout === undefined
        ? {}
        : { timeout: this.config.timeout }),
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    };
  }

  private async cleanup(file: string): Promise<void> {
    if (this.config.keepArtifacts !== true) {
      await removeArtifact(this.runner, file);
    }
  }

  private requireConsent(tool: string): void {
    if (this.config.allowDestructive !== true) {
      throw new PerfError(
        PerfErrorCode.PermissionDenied,
        `${tool} pauses the target and requires explicit consent`,
        [
          "Re-run with --allow-destructive and --yes.",
          "Use dotnet-counters or dotnet-trace for non-intrusive data.",
        ],
      );
    }
  }

  private withMonitor(target: PerfTarget): PerfTarget {
    if (
      target.dotnetMonitorEndpoint === undefined &&
      this.config.dotnetMonitorEndpoint !== undefined
    ) {
      return {
        ...target,
        dotnetMonitorEndpoint: this.config.dotnetMonitorEndpoint,
      };
    }
    return target;
  }

  /** Detect dotnet-monitor and local diagnostic tool availability */
  async detect(
    target: PerfTarget,
  ): Promise<{ monitor: boolean; trace: boolean }> {
    const endpoint =
      target.dotnetMonitorEndpoint ?? this.config.dotnetMonitorEndpoint;
    const monitor =
      endpoint === undefined
        ? false
        : (await probeDotnetMonitor(endpoint)).enabled;
    const trace =
      resolveExecutable("dotnet-trace", {
        ...(this.config.toolPaths === undefined
          ? {}
          : { toolPaths: this.config.toolPaths }),
        ...(this.runner === undefined ? {} : { runner: this.runner }),
      }) !== undefined;
    return { monitor, trace };
  }

  /** CPU profile through EventPipe / speedscope */
  async cpu(
    target: PerfTarget,
    options: { durationMs?: number; outputFile?: string } = {},
  ): Promise<CpuProfile> {
    ensureDotnetTarget(target);
    const { file, format, rawFile } = await collectDotnetTrace(
      this.withMonitor(target),
      {
        ...this.toolOptions(),
        durationMs: options.durationMs ?? 5000,
        format: "speedscope",
        ...(options.outputFile === undefined
          ? {}
          : { outputFile: options.outputFile }),
      },
    );
    if (format === "nettrace") {
      if (options.outputFile === undefined) {
        await this.cleanup(file);
      }
      throw new PerfError(
        PerfErrorCode.UnsupportedPlatform,
        "dotnet-monitor returned a nettrace artifact that cannot be parsed as speedscope",
        [
          "Install dotnet-trace to collect speedscope output directly.",
          "Or convert the nettrace file with 'dotnet-trace convert --format speedscope'.",
        ],
      );
    }
    const content = await readArtifactText(this.runner, file);
    if (options.outputFile === undefined) {
      await this.cleanup(file);
      if (rawFile !== undefined && rawFile !== file) {
        await this.cleanup(rawFile);
      }
    }
    const parsed = parseSpeedscope(content);
    return {
      tool: "dotnet-trace",
      durationMs: options.durationMs ?? parsed.durationMs,
      sampleCount: parsed.sampleCount,
      foldedStacks: parsed.foldedStacks,
      hotSpots: parsed.hotSpots,
    };
  }

  /** GC analysis through dotnet-counters */
  async gc(
    target: PerfTarget,
    options: { durationMs?: number; counters?: string[] } = {},
  ): Promise<GcAnalysisResult> {
    ensureDotnetTarget(target);
    const durationMs = options.durationMs ?? 5000;
    const { text, prometheus, file } = await collectDotnetCounters(
      this.withMonitor(target),
      {
        ...this.toolOptions(),
        durationMs,
        ...(options.counters === undefined
          ? {}
          : { counters: options.counters }),
      },
    );
    try {
      const summary =
        prometheus === true
          ? parseDotnetMonitorMetrics(text, durationMs)
          : parseDotnetCounters(text, durationMs);
      return dotnetCountersToGc(summary);
    } finally {
      if (file !== undefined) {
        await this.cleanup(file);
      }
    }
  }

  /** Object histogram through dotnet-dump + SOS dumpheap -stat */
  async histogram(
    target: PerfTarget,
    options: { top?: number; outputFile?: string } = {},
  ): Promise<HistogramResult> {
    ensureDotnetTarget(target);
    this.requireConsent("dotnet-dump");
    const dump = await collectDotnetDump(this.withMonitor(target), {
      ...this.toolOptions(),
      ...(options.outputFile === undefined
        ? {}
        : { outputFile: options.outputFile }),
    });
    try {
      const text = await analyzeDotnetDump(
        dump.file,
        ["dumpheap -stat"],
        this.toolOptions(),
      );
      const histogram = parseSosHistogram(text);
      if (options.top !== undefined) {
        return {
          ...histogram,
          rows: histogram.rows.slice(0, options.top),
        };
      }
      return histogram;
    } finally {
      if (options.outputFile === undefined) {
        await this.cleanup(dump.file);
      }
    }
  }

  /** Heap summary derived from the SOS object histogram */
  async heap(
    target: PerfTarget,
    options: { top?: number } = {},
  ): Promise<MemoryProfile> {
    const histogram = await this.histogram(target, {
      ...(options.top === undefined ? {} : { top: options.top }),
    });
    return {
      tool: "sos-histo",
      peakBytes: histogram.totalBytes,
      topAllocs: histogram.rows.slice(0, options.top ?? 20).map((row) => ({
        location: row.className,
        sizeBytes: row.bytes,
        count: row.instances,
      })),
      timeline: [],
    };
  }

  /** Thread dump through dotnet-dump + SOS clrthreads / clrstack */
  async threads(target: PerfTarget): Promise<ThreadDump> {
    ensureDotnetTarget(target);
    this.requireConsent("dotnet-dump");
    const dump = await collectDotnetDump(
      this.withMonitor(target),
      this.toolOptions(),
    );
    try {
      const text = await analyzeDotnetDump(
        dump.file,
        ["clrthreads", "clrstack -all"],
        this.toolOptions(),
      );
      return parseSosThreads(text);
    } finally {
      await this.cleanup(dump.file);
    }
  }

  /** Collect a GC dump artifact (object type statistics) */
  async gcdump(
    target: PerfTarget,
    options: { outputFile?: string } = {},
  ): Promise<{ file: string }> {
    ensureDotnetTarget(target);
    this.requireConsent("dotnet-gcdump");
    return collectDotnetGcDump(this.withMonitor(target), {
      ...this.toolOptions(),
      ...(options.outputFile === undefined
        ? {}
        : { outputFile: options.outputFile }),
    });
  }

  /** Collect a full process dump artifact */
  async dump(
    target: PerfTarget,
    options: { outputFile?: string } = {},
  ): Promise<{ file: string }> {
    ensureDotnetTarget(target);
    this.requireConsent("dotnet-dump");
    return collectDotnetDump(this.withMonitor(target), {
      ...this.toolOptions(),
      ...(options.outputFile === undefined
        ? {}
        : { outputFile: options.outputFile }),
    });
  }

  /** Live counters; returns GC stats plus raw samples */
  async counters(
    target: PerfTarget,
    options: { durationMs?: number } = {},
  ): Promise<GcAnalysisResult> {
    return this.gc(target, {
      ...(options.durationMs === undefined
        ? {}
        : { durationMs: options.durationMs }),
    });
  }

  /** Ensure the target has a usable diagnostics toolchain */
  ensureTool(
    name: "dotnet-trace" | "dotnet-dump" | "dotnet-gcdump" | "dotnet-counters",
  ): void {
    const resolved = resolveExecutable(name, {
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (resolved === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        `Executable '${name}' was not found`,
        [
          `Install it with 'dotnet tool install -g ${name}'.`,
          "Or configure a dotnet-monitor endpoint.",
        ],
      );
    }
  }

  /** Parse a BenchmarkDotNet JSON artifact or run a benchmark command */
  async bench(
    options: {
      file?: string;
      command?: string[];
      timeout?: number;
    } = {},
  ): Promise<BenchmarkResult> {
    const { parseBenchmarkDotNetJson } = await import(
      "../parsers/dotnet/benchmarkdotnet.js"
    );
    if (options.file !== undefined) {
      const text = await readArtifactText(this.runner, options.file);
      return parseBenchmarkDotNetJson(text, { source: options.file });
    }
    if (options.command !== undefined && options.command.length > 0) {
      const { LocalCommandRunner } = await import("../runners/runner.js");
      const executable = options.command[0];
      if (executable === undefined) {
        throw new PerfError(
          PerfErrorCode.InvalidInput,
          "dotnet.bench requires an executable",
          ["Pass a dotnet run or bench command explicitly."],
        );
      }
      const runner = this.runner ?? new LocalCommandRunner();
      const result = await runner.run(executable, options.command.slice(1), {
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
        rawArgs: true,
      });
      if (result.exitCode !== 0) {
        const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
        throw new PerfError(
          PerfErrorCode.CommandFailed,
          `dotnet bench command failed${detail === "" ? "" : `: ${detail}`}`,
          ["Run the benchmark suite standalone first; it can take minutes."],
        );
      }
      return parseBenchmarkDotNetJson(result.stdout, { source: "dotnet bench stdout" });
    }
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "dotnet.bench requires --file or --command",
      [
        "Pass --file with a BenchmarkDotNet JSON artifact.",
        "Or pass --command with the benchmark suite launch line.",
      ],
    );
  }

  /** Run an SOS command against a dump file (dotnet.sos capability) */
  async sos(
    target: PerfTarget | undefined,
    options: { file?: string; cmd?: string; timeout?: number } = {},
  ): Promise<{ file: string; command: string; output: string }> {
    void target;
    const file = options.file;
    if (file === undefined || file.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "dotnet.sos requires --file with a process dump",
        [
          "Collect a dump first with `dap perf run dotnet.dump`.",
          "Or pass an existing .dmp file from a previous capture.",
        ],
      );
    }
    this.requireConsent("dotnet-dump");
    const command = options.cmd ?? "dumpheap -stat";
    const output = await analyzeDotnetDump(file, [command], this.toolOptions());
    return { file, command, output };
  }

  /** List dotnet-trace provider profiles (dotnet.trace.providers capability) */
  async listTraceProviders(options: { timeout?: number } = {}): Promise<string[]> {
    const executable = resolveExecutable("dotnet-trace", {
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'dotnet-trace' was not found",
        ["Install it with 'dotnet tool install -g dotnet-trace'."],
      );
    }
    const { LocalCommandRunner } = await import("../runners/runner.js");
    const runner = this.runner ?? new LocalCommandRunner();
    const result = await runner.run(executable, ["list-profiles"], {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split("\n").slice(0, 3).join("\n");
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `dotnet-trace list-profiles failed${detail === "" ? "" : `: ${detail}`}`,
        ["Verify the dotnet-trace tool version supports list-profiles."],
      );
    }
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
  }
}
