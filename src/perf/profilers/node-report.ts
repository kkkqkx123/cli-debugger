/**
 * NodeDiagnostics — Node diagnostic reports and event-loop health
 *
 * report triggers --report-on-signal and parses the JSON report.
 * traceEvents parses existing trace_events files. eventLoopDelay measures
 * perf_hooks monitorEventLoopDelay over CDP. heapSnapshot triggers a
 * snapshot via signal and returns the file reference.
 */

import fs from "node:fs/promises";
import type { PerfConfig } from "../../types/config.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import {
  measureEventLoopDelay,
  readNodeReportFile,
  readTraceEventsFile,
  triggerNodeReport,
} from "../tools/node-report.js";
import type { NodeReportSummary, PerfTarget } from "../types/index.js";

/** Options for NodeDiagnostics */
export interface NodeDiagnosticsOptions {
  config?: Partial<PerfConfig>;
}

/** Options for diagnostic report collection */
export interface NodeReportOptions {
  signal?: string;
  outputDir?: string;
  timeout?: number;
}

/** Node runtime diagnostics backed by reports and CDP probes */
export class NodeDiagnostics {
  private readonly config: Partial<PerfConfig>;

  constructor(options: NodeDiagnosticsOptions = {}) {
    this.config = options.config ?? {};
  }

  /** Trigger and parse a diagnostic report from a running process */
  async report(target: PerfTarget, options: NodeReportOptions = {}): Promise<NodeReportSummary> {
    return triggerNodeReport(target, {
      signal: options.signal ?? "SIGUSR2",
      outputDir: options.outputDir ?? this.config.outputDir ?? ".",
    });
  }

  /** Parse an existing diagnostic report file */
  async reportFromFile(file: string): Promise<NodeReportSummary> {
    return readNodeReportFile(file);
  }

  /** Parse a trace_events JSON file */
  async traceEvents(
    target: PerfTarget,
    options: { file?: string; categories?: string[]; durationMs?: number } = {},
  ): Promise<{ file: string; events: number; top: Array<{ name: string; count: number }> }> {
    void target;
    void options.categories;
    void options.durationMs;
    if (options.file === undefined) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "traceEvents requires an existing trace file",
        ["Capture with node --trace-event-categories first, then pass file explicitly."],
      );
    }
    return readTraceEventsFile(options.file);
  }

  /** Measure event-loop delay percentiles via CDP perf_hooks */
  async eventLoopDelay(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<{ p50Ms: number; p99Ms: number; maxMs: number }> {
    return measureEventLoopDelay(target, {
      durationMs: options.durationMs ?? 5000,
      timeout: options.timeout ?? this.config.timeout ?? 30000,
    });
  }

  /** Trigger a heap snapshot via signal and return the newest snapshot file */
  async heapSnapshot(
    target: PerfTarget,
    options: { signal?: "SIGUSR2"; file?: string; outputDir?: string } = {},
  ): Promise<{ file: string; sizeBytes: number }> {
    if (options.file !== undefined) {
      const stat = await fs.stat(options.file).catch(() => undefined);
      return { file: options.file, sizeBytes: stat?.size ?? 0 };
    }
    try {
      process.kill(target.pid, (options.signal ?? "SIGUSR2") as NodeJS.Signals);
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.AttachFailed,
        `Failed to signal PID ${target.pid} for heap snapshot`,
        ["Launch node with --heapsnapshot-signal=SIGUSR2 first."],
        { cause: error },
      );
    }
    const outputDir = options.outputDir ?? this.config.outputDir ?? ".";
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const entries = await fs.readdir(outputDir).catch(() => [] as string[]);
    const snapshots = entries
      .filter((entry) => entry.endsWith(".heapsnapshot"))
      .sort()
      .reverse();
    const latest = snapshots[0];
    if (latest === undefined) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "No .heapsnapshot file appeared after signalling",
        ["Launch node with --heapsnapshot-signal=SIGUSR2 first."],
      );
    }
    const file = `${outputDir}/${latest}`;
    const stat = await fs.stat(file).catch(() => undefined);
    return { file, sizeBytes: stat?.size ?? 0 };
  }
}
