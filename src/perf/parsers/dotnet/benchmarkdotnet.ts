/**
 * BenchmarkDotNet JSON parser
 *
 * BenchmarkDotNet writes one JSON document per run (a bare array or an
 * object with a Benchmarks array). Each entry carries Mean/StdDev
 * statistics in nanoseconds. Normalizes into the shared BenchmarkResult
 * shape so dotnet.bench results feed benchmark.compare without branches.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type {
  BenchmarkEntry,
  BenchmarkMetric,
  BenchmarkResult,
} from "../../types/index.js";

interface BdnEntry {
  FullName?: unknown;
  Method?: unknown;
  Type?: unknown;
  Mean?: unknown;
  StdDev?: unknown;
  Median?: unknown;
  Min?: unknown;
  Max?: unknown;
  Allocated?: unknown;
  Statistics?: { Mean?: unknown; StandardDeviation?: unknown; Median?: unknown };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asArray(value: unknown): BdnEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (entry): entry is BdnEntry => typeof entry === "object" && entry !== null,
  );
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function benchName(entry: BdnEntry): string | undefined {
  for (const key of ["FullName", "Method", "Type"] as const) {
    const value = entry[key];
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }
  return undefined;
}

function entryMetrics(entry: BdnEntry): BenchmarkMetric[] {
  const stats = asRecord(entry.Statistics);
  const mean = num(entry.Mean) ?? num(stats?.["Mean"]);
  const metrics: BenchmarkMetric[] = [];
  if (mean !== undefined) {
    metrics.push({ name: "score", value: mean, unit: "ns" });
  }
  const deviation = num(entry.StdDev) ?? num(stats?.["StandardDeviation"]);
  if (deviation !== undefined) {
    metrics.push({ name: "scoreError", value: deviation, unit: "ns" });
  }
  const allocated = num(entry.Allocated);
  if (allocated !== undefined) {
    metrics.push({ name: "B/op", value: allocated });
  }
  return metrics;
}

/** Parse BenchmarkDotNet JSON into a BenchmarkResult */
export function parseBenchmarkDotNetJson(
  text: string,
  options: { source?: string } = {},
): BenchmarkResult {
  const source = options.source ?? "BenchmarkDotNet JSON";
  const trimmed = text.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is empty`,
      ["Run the benchmark suite with -f Release and the JSON exporter first."],
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Failed to parse ${source} as JSON`,
      ["BenchmarkDotNet artifacts live under BenchmarkDotNet.Artifacts/results."],
      { cause: error },
    );
  }
  const rawEntries =
    asArray(parsed).length > 0
      ? asArray(parsed)
      : asArray(asRecord(parsed)?.["Benchmarks"]);
  if (rawEntries.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No benchmark entries found in ${source}`,
      ["BenchmarkDotNet JSON exports a Benchmarks array or a bare array of runs."],
    );
  }

  const benchmarks: BenchmarkEntry[] = [];
  const byName = new Map<string, BenchmarkEntry>();
  for (const entry of rawEntries) {
    const name = benchName(entry);
    const metrics = entryMetrics(entry);
    if (name === undefined || metrics.length === 0) {
      continue;
    }
    const existing = byName.get(name);
    if (existing === undefined) {
      const created: BenchmarkEntry = { name, metrics };
      byName.set(name, created);
      benchmarks.push(created);
      continue;
    }
    const merged = new Map(existing.metrics.map((metric) => [metric.name, metric]));
    for (const metric of metrics) {
      merged.set(metric.name, metric);
    }
    existing.metrics = [...merged.values()];
  }
  if (benchmarks.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No benchmark entries with timing data found in ${source}`,
      ["Enable the Mean/StdDev statistics columns in the exporter."],
    );
  }
  return { tool: "benchmarkdotnet", runtime: "dotnet", benchmarks };
}
