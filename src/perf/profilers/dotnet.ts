/**
 * DotnetProfiler — .NET runtime diagnostics
 *
 * dotnet-trace supplies EventPipe CPU profiles rendered as speedscope,
 * dotnet-counters supplies GC and runtime metrics, and dotnet-dump + SOS
 * supplies object histograms and thread dumps. dotnet-monitor is used as
 * an HTTP fallback for remote and containerized targets.
 */

import type { PerfConfig } from "../../types/config.js";
import { readArtifactText, removeArtifact } from "../artifacts.js";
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
}
