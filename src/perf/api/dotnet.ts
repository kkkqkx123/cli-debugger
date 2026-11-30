/**
 * DotnetProfiler — .NET runtime diagnostics
 *
 * dotnet-trace supplies EventPipe CPU profiles rendered as speedscope,
 * dotnet-counters supplies GC and runtime metrics, and dotnet-dump + SOS
 * supplies object histograms and thread dumps. dotnet-monitor is used as
 * an HTTP fallback for remote and containerized targets.
 */

import fs from "node:fs/promises";
import type { PerfConfig } from "../../types/config.js";
import { findExecutable } from "../capability.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { parseDotnetCounters, dotnetCountersToGc } from "../parsers/dotnet-counters.js";
import { parseSosHistogram } from "../parsers/sos-histo.js";
import { parseSosThreads } from "../parsers/sos-threads.js";
import { parseSpeedscope } from "../parsers/speedscope.js";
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
} from "../types.js";

/** Options for DotnetProfiler */
export interface DotnetProfilerOptions {
  config?: Partial<PerfConfig>;
}

/** DotnetProfiler facade */
export class DotnetProfiler {
  private readonly config: Partial<PerfConfig>;

  constructor(options: DotnetProfilerOptions = {}) {
    this.config = options.config ?? {};
  }

  private toolOptions(): { timeout?: number; toolPaths?: Record<string, string> } {
    return {
      ...(this.config.timeout === undefined ? {} : { timeout: this.config.timeout }),
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
    };
  }

  private async cleanup(file: string): Promise<void> {
    if (this.config.keepArtifacts !== true) {
      await fs.rm(file, { force: true }).catch(() => undefined);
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
      return { ...target, dotnetMonitorEndpoint: this.config.dotnetMonitorEndpoint };
    }
    return target;
  }

  /** Detect dotnet-monitor and local diagnostic tool availability */
  async detect(
    target: PerfTarget,
  ): Promise<{ monitor: boolean; trace: boolean }> {
    const endpoint = target.dotnetMonitorEndpoint ?? this.config.dotnetMonitorEndpoint;
    const monitor =
      endpoint === undefined ? false : (await probeDotnetMonitor(endpoint)).enabled;
    const trace =
      findExecutable("dotnet-trace", {
        ...(this.config.toolPaths === undefined
          ? {}
          : { toolPaths: this.config.toolPaths }),
      }) !== undefined;
    return { monitor, trace };
  }

  /** CPU profile through EventPipe / speedscope */
  async cpu(
    target: PerfTarget,
    options: { durationMs?: number; outputFile?: string } = {},
  ): Promise<CpuProfile> {
    ensureDotnetTarget(target);
    const { file } = await collectDotnetTrace(this.withMonitor(target), {
      ...this.toolOptions(),
      durationMs: options.durationMs ?? 5000,
      format: "speedscope",
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
    });
    const content = await fs.readFile(file, "utf8");
    if (options.outputFile === undefined) {
      await this.cleanup(file);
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
    const { text } = await collectDotnetCounters(this.withMonitor(target), {
      ...this.toolOptions(),
      durationMs: options.durationMs ?? 5000,
      ...(options.counters === undefined ? {} : { counters: options.counters }),
    });
    const summary = parseDotnetCounters(text, options.durationMs ?? 5000);
    return dotnetCountersToGc(summary);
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
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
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
    const dump = await collectDotnetDump(this.withMonitor(target), this.toolOptions());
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
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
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
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
    });
  }

  /** Live counters; returns GC stats plus raw samples */
  async counters(
    target: PerfTarget,
    options: { durationMs?: number } = {},
  ): Promise<GcAnalysisResult> {
    return this.gc(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
  }

  /** Ensure the target has a usable diagnostics toolchain */
  ensureTool(name: "dotnet-trace" | "dotnet-dump" | "dotnet-gcdump" | "dotnet-counters"): void {
    const resolved = findExecutable(name, {
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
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
