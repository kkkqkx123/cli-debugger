/**
 * heapDiffAnalysis composition — heap growth and leak hints
 *
 * Samples two histograms (JVM jmap, Go heap, CDP snapshot or massif)
 * and reports per-class byte growth with GROWTH_* findings.
 */

import type { PerfConfig } from "../../types/config.js";
import type { PerfComposeDeps } from "./deps.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type {
  Finding,
  HeapDiffResult,
  HistogramResult,
  PerfRuntime,
  PerfTarget,
} from "../types/index.js";

/** Options for heapDiffAnalysis */
export interface HeapDiffOptions {
  baseline?: HistogramResult;
  intervalMs?: number;
  warmup?: boolean;
  top?: number;
  thresholdBytes?: number;
}

/** Options for histogram diffing shared by file-based capabilities */
export interface DiffHistogramsOptions {
  runtime: PerfRuntime;
  top?: number;
  thresholdBytes?: number;
}

/**
 * Diff two histograms without touching a target. Used by mem.diff for
 * live sampling and by node.heap.diff / dotnet.gcdump.diff for file
 * based comparisons.
 */
export function diffHistograms(
  baseline: HistogramResult,
  current: HistogramResult,
  options: DiffHistogramsOptions,
): HeapDiffResult {
  const top = options.top ?? 20;
  const thresholdBytes = options.thresholdBytes ?? 1024 * 1024;
  const baseByClass = new Map(baseline.rows.map((row) => [row.className, row]));
  const growth: HeapDiffResult["growth"] = [];
  for (const row of current.rows) {
    const base = baseByClass.get(row.className);
    const bytesDelta = row.bytes - (base?.bytes ?? 0);
    const instancesDelta = row.instances - (base?.instances ?? 0);
    if (bytesDelta < thresholdBytes) {
      continue;
    }
    const growthRate =
      (base?.bytes ?? 0) === 0 ? 1 : bytesDelta / (base?.bytes ?? 1);
    growth.push({ className: row.className, instancesDelta, bytesDelta, growthRate });
  }
  growth.sort((a, b) => b.bytesDelta - a.bytesDelta);

  const findings: Finding[] = [];
  for (const entry of growth.slice(0, top)) {
    findings.push({
      severity: entry.growthRate > 0.5 ? "warning" : "info",
      code: entry.growthRate > 0.5 ? "MEMORY_GROWTH_FAST" : "MEMORY_GROWTH",
      message: `${entry.className} grew by ${entry.bytesDelta} bytes`,
      detail: `growthRate=${entry.growthRate.toFixed(2)}`,
    });
  }

  return {
    runtime: options.runtime,
    baseline,
    current,
    growth: growth.slice(0, top),
    findings,
  };
}

/** Heap growth analysis across runtimes */
export async function heapDiffAnalysis(
  target: PerfTarget,
  options: HeapDiffOptions = {},
  deps: PerfComposeDeps = {},
): Promise<HeapDiffResult> {
  const config = deps.config ?? {};
  const runner = deps.runner;
  const top = options.top ?? 20;
  const thresholdBytes = options.thresholdBytes ?? 1024 * 1024;
  const intervalMs = options.intervalMs ?? 10000;

  const baseline = options.baseline ?? (await sampleHistogram(target, config, runner));
  if (intervalMs > 0 && options.baseline === undefined) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const current = await sampleHistogram(target, config, runner);

  const baseByClass = new Map(baseline.rows.map((row) => [row.className, row]));
  const growth: HeapDiffResult["growth"] = [];
  for (const row of current.rows) {
    const base = baseByClass.get(row.className);
    const bytesDelta = row.bytes - (base?.bytes ?? 0);
    const instancesDelta = row.instances - (base?.instances ?? 0);
    if (bytesDelta < thresholdBytes) {
      continue;
    }
    const growthRate =
      (base?.bytes ?? 0) === 0 ? 1 : bytesDelta / (base?.bytes ?? 1);
    growth.push({ className: row.className, instancesDelta, bytesDelta, growthRate });
  }
  growth.sort((a, b) => b.bytesDelta - a.bytesDelta);

  const findings: Finding[] = [];
  for (const entry of growth.slice(0, top)) {
    findings.push({
      severity: entry.growthRate > 0.5 ? "warning" : "info",
      code: entry.growthRate > 0.5 ? "MEMORY_GROWTH_FAST" : "MEMORY_GROWTH",
      message: `${entry.className} grew by ${entry.bytesDelta} bytes`,
      detail: `growthRate=${entry.growthRate.toFixed(2)}`,
    });
  }

  return {
    runtime: target.runtime,
    baseline,
    current,
    growth: growth.slice(0, top),
    findings,
  };
}

async function sampleHistogram(
  target: PerfTarget,
  config: Partial<PerfConfig>,
  runner: ExternalCommandRunner | undefined,
): Promise<HistogramResult> {
  if (target.runtime === "jvm") {
    const { HeapAnalyzer } = await import("../analysis/heap.js");
    return new HeapAnalyzer({ config, ...(runner === undefined ? {} : { runner }) }).histogram(target);
  }
  if (target.runtime === "go") {
    const { GoProfiler } = await import("../profilers/go.js");
    const profile = await new GoProfiler({ config, ...(runner === undefined ? {} : { runner }) }).heap(target);
    const rows = profile.hotSpots.slice(0, 50).map((entry) => ({
      className: entry.function,
      instances: 1,
      bytes: Math.round(entry.flatPercent * 1024),
    }));
    return {
      rows,
      totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
      totalInstances: rows.reduce((sum, row) => sum + row.instances, 0),
      timestamp: new Date(),
    };
  }
  if (target.runtime === "js") {
    const { NodeProfiler } = await import("../profilers/node.js");
    return new NodeProfiler({ config }).cdpHeapSnapshot(target);
  }
  if (target.runtime === "python") {
    const { PerfError, PerfErrorCode } = await import("../errors.js");
    throw new PerfError(
      PerfErrorCode.NotImplemented,
      "Heap diff needs tracemalloc snapshots for Python targets",
      ["Add in-process tracemalloc snapshots at the leak site."]
    );
  }
  const { PerfError, PerfErrorCode } = await import("../errors.js");
  throw new PerfError(
    PerfErrorCode.InvalidInput,
    "Heap diff needs an attachable heap for native targets",
    ["Use memoryProfile with a launch command for native heap curves."]
  );
}
