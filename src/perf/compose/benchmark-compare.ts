/**
 * Benchmark comparison composition
 *
 * Compares two normalized BenchmarkResult documents by benchmark name and
 * metric name, producing the comparison view consumed by reports and gates.
 */

import type {
  BenchmarkComparison,
  BenchmarkEntry,
  BenchmarkMetric,
  BenchmarkResult,
  Finding,
} from "../types/index.js";

/** Options for compareBenchmarkResults */
export interface BenchmarkCompareOptions {
  /** Maximum comparison rows to keep */
  top?: number;
  /** Minimum absolute delta (percent) kept in comparison rows */
  thresholdPercent?: number;
  /** Delta (percent) that raises a regression finding */
  regressionPercent?: number;
}

function lowerIsBetter(metric: BenchmarkMetric): boolean {
  const name = metric.name.toLowerCase();
  return (
    name.includes("ns/op") ||
    name.includes("ms/op") ||
    name.includes("us/op") ||
    name.includes("time") ||
    name.includes("b/op") ||
    name.includes("allocs/op")
  );
}

function pickMetric(entry: BenchmarkEntry, name: string): BenchmarkMetric | undefined {
  return (
    entry.metrics.find((metric) => metric.name === name) ??
    entry.metrics.find((metric) => metric.name === "score") ??
    entry.metrics[0]
  );
}

function verdictOf(deltaPercent: number, lower: boolean, threshold: number): BenchmarkComparison["verdict"] {
  if (Math.abs(deltaPercent) < threshold) {
    return "unchanged";
  }
  if (lower) {
    return deltaPercent > 0 ? "slower" : "faster";
  }
  return deltaPercent > 0 ? "faster" : "slower";
}

/** Compare a baseline and a current benchmark result */
export function compareBenchmarkResults(
  baseline: BenchmarkResult,
  current: BenchmarkResult,
  options: BenchmarkCompareOptions = {},
): BenchmarkResult {
  const top = options.top ?? 50;
  const threshold = options.thresholdPercent ?? 1;
  const regression = options.regressionPercent ?? 5;
  const baselineByName = new Map(baseline.benchmarks.map((entry) => [entry.name, entry]));
  const currentNames = new Set(current.benchmarks.map((entry) => entry.name));
  const comparisons: BenchmarkComparison[] = [];
  const findings: Finding[] = [...(current.findings ?? [])];

  for (const entry of current.benchmarks) {
    const base = baselineByName.get(entry.name);
    if (base === undefined) {
      findings.push({
        severity: "info",
        code: "BENCHMARK_ADDED",
        message: `Benchmark ${entry.name} is new in the current run`,
      });
      continue;
    }
    for (const metric of entry.metrics) {
      const baselineMetric = pickMetric(base, metric.name);
      if (baselineMetric === undefined) {
        continue;
      }
      const denominator = Math.abs(baselineMetric.value);
      const deltaPercent =
        denominator === 0 ? 0 : ((metric.value - baselineMetric.value) / denominator) * 100;
      const lower = lowerIsBetter(metric);
      const verdict = verdictOf(deltaPercent, lower, threshold);
      comparisons.push({
        name: entry.name,
        metric: metric.name,
        baseline: baselineMetric.value,
        current: metric.value,
        deltaPercent,
        verdict,
      });
    }
  }

  for (const entry of baseline.benchmarks) {
    if (!currentNames.has(entry.name)) {
      findings.push({
        severity: "info",
        code: "BENCHMARK_REMOVED",
        message: `Benchmark ${entry.name} is missing from the current run`,
      });
    }
  }

  comparisons.sort((a, b) => Math.abs(b.deltaPercent) - Math.abs(a.deltaPercent));
  const kept = comparisons.slice(0, top);

  for (const comparison of kept) {
    const magnitude = Math.abs(comparison.deltaPercent);
    if (comparison.verdict === "slower" && magnitude >= regression) {
      findings.push({
        severity: "warning",
        code: "BENCHMARK_REGRESSION",
        message: `${comparison.name} ${comparison.metric} regressed by ${magnitude.toFixed(1)}%`,
      });
    } else if (comparison.verdict === "faster" && magnitude >= regression) {
      findings.push({
        severity: "info",
        code: "BENCHMARK_IMPROVEMENT",
        message: `${comparison.name} ${comparison.metric} improved by ${magnitude.toFixed(1)}%`,
      });
    }
  }

  return {
    tool: "benchstat",
    runtime: current.runtime === "unknown" ? baseline.runtime : current.runtime,
    benchmarks: current.benchmarks,
    comparison: kept,
    findings: findings.slice(0, 20),
  };
}