/**
 * JMH result parser
 *
 * JMH exports benchmark data as a JSON array (the canonical format) or a
 * CSV table. JSON parsing delegates to the shared benchmark document
 * parser; CSV parsing maps the header row into BenchmarkEntry metrics so
 * comparison and reporting need no per-format branches.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import { parseBenchmarkResult } from "../common/benchmark.js";
import type { BenchmarkEntry, BenchmarkResult, BenchmarkMetric } from "../../types/index.js";

function normalizeColumn(name: string): string {
  return name.trim().toLowerCase().replaceAll(" ", "").replaceAll("_", "");
}

function parseCsvNumber(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseFloat(value.trim().replaceAll(",", ""));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parse a JMH CSV export into a BenchmarkResult */
export function parseJmhCsv(text: string, source = "JMH CSV"): BenchmarkResult {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length < 2) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} has no benchmark rows`,
      ["Run JMH with `-rf csv -rff <file>` to produce a CSV table."],
    );
  }
  const headers = lines[0]?.split(",").map(normalizeColumn) ?? [];
  const nameIndex = headers.indexOf("benchmark");
  const scoreIndex = headers.indexOf("score");
  if (nameIndex < 0 || scoreIndex < 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is missing Benchmark or Score columns`,
      ["Run JMH with `-rf csv -rff <file>` to produce a CSV table."],
    );
  }
  const unitIndex = headers.indexOf("units");
  const errorIndex = headers.indexOf("scoreerror");
  const samplesIndex = headers.indexOf("samples");
  const threadsIndex = headers.indexOf("threads");

  const entries: BenchmarkEntry[] = [];
  const byName = new Map<string, BenchmarkEntry>();
  for (const line of lines.slice(1)) {
    const cols = line.split(",");
    const name = cols[nameIndex]?.trim();
    const score = parseCsvNumber(cols[scoreIndex]);
    if (name === undefined || name === "" || score === undefined) {
      continue;
    }
    const metrics: BenchmarkMetric[] = [];
    const unit = cols[unitIndex]?.trim();
    metrics.push({
      name: "score",
      value: score,
      ...(unit !== undefined && unit !== "" ? { unit } : {}),
    });
    const scoreError = errorIndex >= 0 ? parseCsvNumber(cols[errorIndex]) : undefined;
    if (scoreError !== undefined) {
      metrics.push({ name: "scoreError", value: scoreError, ...(unit !== undefined && unit !== "" ? { unit } : {}) });
    }
    const samples = samplesIndex >= 0 ? parseCsvNumber(cols[samplesIndex]) : undefined;
    const threads = threadsIndex >= 0 ? parseCsvNumber(cols[threadsIndex]) : undefined;
    const entry: BenchmarkEntry = {
      name,
      metrics,
      ...(samples !== undefined && samples > 0 ? { iterations: Math.round(samples) } : {}),
    };
    void threads;
    const existing = byName.get(name);
    if (existing === undefined) {
      byName.set(name, entry);
      entries.push(entry);
      continue;
    }
    // Same benchmark reported multiple times (params): merge metrics.
    const merged = new Map(existing.metrics.map((metric) => [metric.name, metric]));
    for (const metric of entry.metrics) {
      merged.set(metric.name, metric);
    }
    existing.metrics = [...merged.values()];
  }
  if (entries.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No benchmark entries found in ${source}`,
      ["Run JMH with `-rf csv -rff <file>` and keep score columns intact."],
    );
  }
  return { tool: "jmh", runtime: "jvm", benchmarks: entries };
}

/** Parse a JMH JSON export into a BenchmarkResult */
export function parseJmhJson(text: string, source = "JMH JSON"): BenchmarkResult {
  return parseBenchmarkResult(text, { tool: "jmh", runtime: "jvm", source });
}

/** Parse a JMH JSON or CSV document, auto-detecting the format */
export function parseJmhResult(text: string, source = "JMH result"): BenchmarkResult {
  const trimmed = text.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is empty`,
      ["Run JMH with `-rf json` or `-rf csv` to produce a result file."],
    );
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return parseJmhJson(trimmed, source);
  }
  return parseJmhCsv(trimmed, source);
}
