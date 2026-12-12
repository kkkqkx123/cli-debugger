/**
 * Benchmark result types
 *
 * Unified shape for JMH, benchstat, BenchmarkDotNet, criterion and
 * `go test -bench` so comparison and reporting do not need per-tool
 * branches.
 */

import type { PerfRuntime } from "./target.js";
import type { Finding } from "./result.js";

/** Tool that produced a benchmark result */
export type BenchmarkTool =
  | "jmh"
  | "benchstat"
  | "benchmarkdotnet"
  | "criterion"
  | "go-bench";

/** One named metric of a benchmark entry */
export interface BenchmarkMetric {
  /** Metric name, e.g. ns/op, B/op, allocs/op or score */
  name: string;
  /** Metric value */
  value: number;
  /** Optional unit carried by the source tool */
  unit?: string;
}

/** One benchmark row */
export interface BenchmarkEntry {
  /** Benchmark name, unique inside one result */
  name: string;
  /** Measured metrics; the first metric is treated as the primary one */
  metrics: BenchmarkMetric[];
  /** Iteration count when the source tool reports it */
  iterations?: number;
  /** Raw primary-metric samples when available */
  samples?: number[];
}

/** Baseline/current comparison for one benchmark metric */
export interface BenchmarkComparison {
  name: string;
  metric: string;
  baseline: number;
  current: number;
  /** Positive means slower when lower is better (ns/op), higher is better for score */
  deltaPercent: number;
  verdict: "faster" | "slower" | "unchanged";
}

/** Normalized benchmark result shared by P1 capabilities */
export interface BenchmarkResult {
  tool: BenchmarkTool;
  runtime: PerfRuntime;
  benchmarks: BenchmarkEntry[];
  comparison?: BenchmarkComparison[];
  findings?: Finding[];
}