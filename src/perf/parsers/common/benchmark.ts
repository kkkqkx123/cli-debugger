/**
 * Benchmark document parser
 *
 * Normalizes a normalized BenchmarkResult JSON document or a JMH JSON
 * export into the shared BenchmarkResult shape used by P1 capabilities.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type {
  BenchmarkEntry,
  BenchmarkMetric,
  BenchmarkResult,
  BenchmarkTool,
  PerfRuntime,
} from "../../types/index.js";

/** Options for benchmark document parsing */
export interface ParseBenchmarkOptions {
  tool?: BenchmarkTool;
  runtime?: PerfRuntime;
  source?: string;
}

const VALID_TOOLS: readonly BenchmarkTool[] = [
  "jmh",
  "benchstat",
  "benchmarkdotnet",
  "criterion",
  "go-bench",
];

const VALID_RUNTIMES: readonly PerfRuntime[] = [
  "jvm",
  "go",
  "python",
  "js",
  "rust",
  "dotnet",
  "ruby",
  "php",
  "native",
  "unknown",
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function metricFrom(raw: unknown): BenchmarkMetric | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const name = stringValue(record["name"]);
  const value = numberValue(record["value"]);
  if (name === undefined || value === undefined) {
    return undefined;
  }
  const unit = stringValue(record["unit"]);
  return {
    name,
    value,
    ...(unit === undefined ? {} : { unit }),
  };
}

function normalizeMetrics(raw: unknown): BenchmarkMetric[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const metrics: BenchmarkMetric[] = [];
  for (const item of raw) {
    const metric = metricFrom(item);
    if (metric !== undefined) {
      metrics.push(metric);
    }
  }
  return metrics;
}

function normalizeEntry(raw: unknown): BenchmarkEntry | undefined {
  const record = asRecord(raw);
  if (record === undefined) {
    return undefined;
  }
  const name = stringValue(record["name"]) ?? stringValue(record["benchmark"]);
  if (name === undefined) {
    return undefined;
  }
  const metrics = normalizeMetrics(record["metrics"]);
  if (metrics.length === 0) {
    const primary = asRecord(record["primaryMetric"]);
    const score = primary === undefined ? undefined : numberValue(primary["score"]);
    if (score !== undefined) {
      const unit = primary === undefined ? undefined : stringValue(primary["scoreUnit"]);
      metrics.push({
        name: "score",
        value: score,
        ...(unit === undefined ? {} : { unit }),
      });
    }
    const secondary = asRecord(record["secondaryMetrics"]);
    if (secondary !== undefined) {
      for (const [key, value] of Object.entries(secondary)) {
        const numeric = numberValue(asRecord(value)?.["score"] ?? value);
        if (numeric !== undefined) {
          metrics.push({ name: key, value: numeric });
        }
      }
    }
    const direct = numberValue(record["value"]);
    if (metrics.length === 0 && direct !== undefined) {
      metrics.push({ name: "score", value: direct });
    }
  }
  if (metrics.length === 0) {
    return undefined;
  }
  const iterations = numberValue(record["iterations"]);
  const samplesRaw = record["samples"];
  const samples =
    Array.isArray(samplesRaw) && samplesRaw.every((value) => typeof value === "number")
      ? (samplesRaw as number[])
      : undefined;
  return {
    name,
    metrics,
    ...(iterations === undefined ? {} : { iterations }),
    ...(samples === undefined ? {} : { samples }),
  };
}

function dedupe(entries: BenchmarkEntry[]): BenchmarkEntry[] {
  const byName = new Map<string, BenchmarkEntry>();
  for (const entry of entries) {
    const existing = byName.get(entry.name);
    if (existing === undefined) {
      byName.set(entry.name, entry);
      continue;
    }
    const merged = new Map<string, BenchmarkMetric>(
      existing.metrics.map((metric) => [metric.name, metric]),
    );
    for (const metric of entry.metrics) {
      merged.set(metric.name, metric);
    }
    byName.set(entry.name, { ...existing, metrics: [...merged.values()] });
  }
  return [...byName.values()];
}

function resolveTool(value: unknown, fallback: BenchmarkTool): BenchmarkTool {
  return typeof value === "string" && (VALID_TOOLS as readonly string[]).includes(value)
    ? (value as BenchmarkTool)
    : fallback;
}

function resolveRuntime(value: unknown, fallback: PerfRuntime): PerfRuntime {
  return typeof value === "string" && (VALID_RUNTIMES as readonly string[]).includes(value)
    ? (value as PerfRuntime)
    : fallback;
}

function parseDocument(parsed: unknown, options: ParseBenchmarkOptions): BenchmarkResult {
  const source = options.source ?? "benchmark document";
  const array = Array.isArray(parsed) ? parsed : undefined;
  if (array !== undefined) {
    const entries = dedupe(
      array
        .map((item) => normalizeEntry(item))
        .filter((entry): entry is BenchmarkEntry => entry !== undefined),
    );
    if (entries.length === 0) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        `No benchmark entries found in ${source}`,
        ["Provide a BenchmarkResult JSON document or a JMH JSON array."],
      );
    }
    const looksJmh = array.some((item) => asRecord(item)?.["benchmark"] !== undefined);
    return {
      tool: options.tool ?? (looksJmh ? "jmh" : "benchstat"),
      runtime: options.runtime ?? (looksJmh ? "jvm" : "unknown"),
      benchmarks: entries,
    };
  }

  const record = asRecord(parsed);
  if (record === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Unsupported benchmark document shape in ${source}`,
      ["Provide a BenchmarkResult JSON object or a JMH JSON array."],
    );
  }

  const rawBenchmarks = record["benchmarks"];
  let entries: BenchmarkEntry[];
  if (Array.isArray(rawBenchmarks)) {
    entries = rawBenchmarks
      .map((item) => normalizeEntry(item))
      .filter((entry): entry is BenchmarkEntry => entry !== undefined);
  } else {
    const map = asRecord(rawBenchmarks);
    entries =
      map === undefined
        ? []
        : Object.entries(map)
            .map(([name, value]) => normalizeEntry({ name, value }))
            .filter((entry): entry is BenchmarkEntry => entry !== undefined);
  }
  if (entries.length === 0) {
    const single = normalizeEntry(record);
    if (single !== undefined) {
      entries = [single];
    }
  }
  entries = dedupe(entries);
  if (entries.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No benchmark entries found in ${source}`,
      ["Provide a BenchmarkResult JSON document or a JMH JSON array."],
    );
  }
  return {
    tool: resolveTool(record["tool"], options.tool ?? "benchstat"),
    runtime: resolveRuntime(record["runtime"], options.runtime ?? "unknown"),
    benchmarks: entries,
    ...(Array.isArray(record["comparison"])
      ? { comparison: record["comparison"] as BenchmarkResult["comparison"] }
      : {}),
    ...(Array.isArray(record["findings"])
      ? { findings: record["findings"] as BenchmarkResult["findings"] }
      : {}),
  };
}

/** Parse a benchmark JSON document into a BenchmarkResult */
export function parseBenchmarkResult(
  text: string,
  options: ParseBenchmarkOptions = {},
): BenchmarkResult {
  const source = options.source ?? "benchmark document";
  const trimmed = text.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is empty`,
      ["Write a BenchmarkResult JSON document or a JMH JSON export first."],
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Failed to parse ${source} as JSON`,
      ["Check that the file contains valid JSON without trailing text."],
      { cause: error },
    );
  }
  return parseDocument(parsed, { ...options, source });
}