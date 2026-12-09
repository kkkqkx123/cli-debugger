/**
 * memoryProfile composition — unified cross-language memoryprofile
 *
 * Produces current/peak bytes, top allocation sites and a timeline for
 * any runtime, delegating to the matching heap profiler.
 */

import type { PerfComposeDeps } from "./deps.js";
import type { Finding, MemoryProfileResult, PerfTarget } from "../types/index.js";
import { resolveRuntimeProvider } from "../runtime/index.js";

/** Options for memoryProfile */
export interface MemoryProfileComposeOptions {
  durationMs?: number;
  top?: number;
  outputFile?: string;
  command?: string[];
}

/** Cross-language memoryprofile with a unified result shape */
export async function memoryProfile(
  target: PerfTarget,
  options: MemoryProfileComposeOptions = {},
  deps: PerfComposeDeps = {},
): Promise<MemoryProfileResult> {
  const config = deps.config ?? {};
  const runner = deps.runner;
  const top = options.top ?? 20;
  const findings: Finding[] = [];

  const provider = resolveRuntimeProvider(target.runtime);
  if (provider?.memory !== undefined) {
    const provided = await provider.memory(
      target,
      {
        top,
        ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
        ...(options.command === undefined ? {} : { command: options.command }),
        ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      },
      { config, ...(runner === undefined ? {} : { runner }) },
    );
    if (provided !== null) {
      return {
        runtime: target.runtime,
        tool: provided.tool,
        currentBytes: provided.peakBytes,
        peakBytes: provided.peakBytes,
        topAllocs: provided.topAllocs.slice(0, top).map((entry) => ({
          location: entry.location,
          bytes: entry.sizeBytes,
          count: entry.count,
        })),
        timeline: provided.timeline.map((entry) => ({ t: entry.t, bytes: entry.heapBytes })),
        findings,
      };
    }
  }

  if (target.runtime === "jvm") {
    const { HeapAnalyzer } = await import("../analysis/heap.js");
    const heap = new HeapAnalyzer({ config, ...(runner === undefined ? {} : { runner }) });
    const [summary, histogram] = await Promise.all([
      heap.summary(target),
      heap.histogram(target, { top }),
    ]);
    if (summary.heapConfig.max > 0 && summary.heapUsage.used / summary.heapConfig.max > 0.9) {
      findings.push({
        severity: "critical",
        code: "HEAP_USED_HIGH",
        message: "JVM heap usage is above 90%",
      });
    }
    return {
      runtime: target.runtime,
      tool: "jmap",
      currentBytes: summary.heapUsage.used,
      peakBytes: summary.heapUsage.committed,
      topAllocs: histogram.rows.slice(0, top).map((row) => ({
        location: row.className,
        bytes: row.bytes,
        count: row.instances,
      })),
      timeline: [{ t: 0, bytes: summary.heapUsage.used }],
      findings,
    };
  }

  if (target.runtime === "go") {
    const { GoProfiler } = await import("../profilers/go.js");
    const profile = await new GoProfiler({ config, ...(runner === undefined ? {} : { runner }) }).heap(target, { top });
    return {
      runtime: target.runtime,
      tool: "pprof",
      currentBytes: 0,
      peakBytes: 0,
      topAllocs: profile.hotSpots.slice(0, top).map((entry) => ({
        location: entry.function,
        bytes: 0,
        count: 0,
      })),
      timeline: [],
      findings,
    };
  }

  if (target.runtime === "python") {
    const { PerfError, PerfErrorCode } = await import("../errors.js");
    throw new PerfError(
      PerfErrorCode.NotImplemented,
      "Python memory requires in-process tracemalloc instrumentation",
      [
        "Add tracemalloc snapshots at the leak site.",
        "Use py-spy record or cProfile for CPU-led triage instead.",
      ],
    );
  }

  if (target.runtime === "js") {
    const { NodeProfiler } = await import("../profilers/node.js");
    const histogram = await new NodeProfiler({ config }).cdpHeapSnapshot(target);
    return {
      runtime: target.runtime,
      tool: "cdp-heap",
      currentBytes: histogram.totalBytes,
      peakBytes: histogram.totalBytes,
      topAllocs: histogram.rows.slice(0, top).map((row) => ({
        location: row.className,
        bytes: row.bytes,
        count: row.instances,
      })),
      timeline: [{ t: 0, bytes: histogram.totalBytes }],
      findings,
    };
  }

  if (options.command !== undefined && options.command.length > 0) {
    const { MemoryAnalyzer } = await import("../analysis/memory.js");
    const profile = await new MemoryAnalyzer({ config, ...(runner === undefined ? {} : { runner }) }).massif(options.command, {
      timeout: options.durationMs ?? 120000,
    });
    if (profile.peakBytes > 0) {
      findings.push({
        severity: "info",
        code: "MEMORY_PEAK",
        message: `Native peak heap is ${profile.peakBytes} bytes`,
      });
    }
    return {
      runtime: target.runtime,
      tool: "massif",
      currentBytes: profile.peakBytes,
      peakBytes: profile.peakBytes,
      topAllocs: profile.topAllocs.slice(0, top).map((entry) => ({
        location: entry.location,
        bytes: entry.sizeBytes,
        count: entry.count,
      })),
      timeline: profile.timeline.map((entry) => ({ t: entry.t, bytes: entry.heapBytes })),
      findings,
    };
  }
  const { PerfError, PerfErrorCode } = await import("../errors.js");
  throw new PerfError(
    PerfErrorCode.InvalidInput,
    "Native memory analysis wraps the program launch",
    ["Pass the launch command to memoryProfile explicitly."],
  );
}
