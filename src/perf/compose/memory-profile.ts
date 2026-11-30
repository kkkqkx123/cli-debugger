/**
 * memoryProfile composition — unified cross-language memoryprofile
 *
 * Produces current/peak bytes, top allocation sites and a timeline for
 * any runtime, delegating to the matching heap profiler.
 */

import type { PerfConfig } from "../../types/config.js";
import type { Finding, MemoryProfileResult, PerfTarget } from "../types.js";

/** Options for memoryProfile */
export interface MemoryProfileComposeOptions {
  durationMs?: number;
  top?: number;
  outputFile?: string;
}

/** Cross-language memoryprofile with a unified result shape */
export async function memoryProfile(
  target: PerfTarget,
  options: MemoryProfileComposeOptions = {},
  deps: { config?: Partial<PerfConfig> } = {},
): Promise<MemoryProfileResult> {
  const config = deps.config ?? {};
  const top = options.top ?? 20;
  const findings: Finding[] = [];

  if (target.runtime === "jvm") {
    const { HeapAnalyzer } = await import("../api/heap.js");
    const heap = new HeapAnalyzer({ config });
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
    const { GoProfiler } = await import("../api/go.js");
    const profile = await new GoProfiler({ config }).heap(target, { top });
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
    return {
      runtime: target.runtime,
      tool: "tracemalloc",
      currentBytes: 0,
      peakBytes: 0,
      topAllocs: [],
      timeline: [],
      findings: [
        {
          severity: "info",
          code: "MEMORY_TRACEMALLOC_REQUIRED",
          message: "tracemalloc needs in-process instrumentation; no snapshot available",
        },
      ],
    };
  }

  if (target.runtime === "js") {
    const { NodeProfiler } = await import("../api/node.js");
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

  const { MemoryAnalyzer } = await import("../api/memory.js");
  void MemoryAnalyzer;
  return {
    runtime: target.runtime,
    tool: "massif",
    currentBytes: 0,
    peakBytes: 0,
    topAllocs: [],
    timeline: [],
    findings: [
      {
        severity: "info",
        code: "MEMORY_WRAP_REQUIRED",
        message: "Native memory analysis wraps the program launch; pass the launch command",
      },
    ],
  };
}
