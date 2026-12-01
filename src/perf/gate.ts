/**
 * Perf regression gate
 *
 * Compares metrics extracted from two runs (or report files) against
 * regression thresholds. Used by CI to fail a build when CPU, RSS, heap or
 * GC pause regress beyond an allowed delta.
 */

import type { Finding } from "./types.js";

/** Metric names supported by the gate */
export type GateMetricName = "cpu" | "rss" | "heap" | "gcPause" | "threads";

/** A parsed regression threshold */
export interface GateThreshold {
  metric: GateMetricName;
  /** Allowed positive delta before the gate fails */
  value: number;
  unit: string;
}

/** Per-metric comparison result */
export interface GateMetricResult {
  name: GateMetricName;
  baseline: number | undefined;
  current: number | undefined;
  delta: number | undefined;
  threshold: number;
  unit: string;
  violated: boolean;
}

/** Gate result */
export interface GateResult {
  pass: boolean;
  baselineRunId: string;
  currentRunId: string;
  metrics: GateMetricResult[];
  violations: Finding[];
}

const BYTE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  kib: 1024,
  mib: 1024 * 1024,
  gib: 1024 * 1024 * 1024,
};

const TIME_UNITS: Record<string, number> = {
  ms: 1,
  s: 1000,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Find the first matching numeric field anywhere in a report */
function findNumberDeep(value: unknown, keys: string[], depth = 0): number | undefined {
  if (depth > 6 || !isRecord(value)) {
    return undefined;
  }
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  for (const entry of Object.values(value)) {
    const found = findNumberDeep(entry, keys, depth + 1);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function processSection(report: unknown): Record<string, unknown> | undefined {
  if (!isRecord(report)) {
    return undefined;
  }
  const direct = report["sections"];
  if (isRecord(direct) && isRecord(direct["process"])) {
    return direct["process"];
  }
  const result = report["result"];
  if (isRecord(result)) {
    return processSection(result);
  }
  if (isRecord(report["process"])) {
    return report["process"] as Record<string, unknown>;
  }
  return undefined;
}

function readNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  if (record === undefined) {
    return undefined;
  }
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Extract gate metrics from a checkup / diagnose / envelope report */
export function extractMetrics(report: unknown): Partial<Record<GateMetricName, number>> {
  const process = processSection(report);
  const metrics: Partial<Record<GateMetricName, number>> = {};
  const cpu = readNumber(process, "cpuPercent");
  const rss = readNumber(process, "rssBytes");
  const threads = readNumber(process, "threadCount");
  if (cpu !== undefined) {
    metrics.cpu = cpu;
  }
  if (rss !== undefined) {
    metrics.rss = rss;
  }
  if (threads !== undefined) {
    metrics.threads = threads;
  }
  if (isRecord(report) && Array.isArray(report["timeline"])) {
    const timeline = report["timeline"];
    const last = timeline[timeline.length - 1];
    if (isRecord(last)) {
      if (metrics.cpu === undefined && typeof last["cpuPercent"] === "number") {
        metrics.cpu = last["cpuPercent"];
      }
      if (metrics.rss === undefined && typeof last["rssBytes"] === "number") {
        metrics.rss = last["rssBytes"];
      }
      if (metrics.threads === undefined && typeof last["threadCount"] === "number") {
        metrics.threads = last["threadCount"];
      }
      if (typeof last["gcPauseMs"] === "number") {
        metrics.gcPause = last["gcPauseMs"];
      }
    }
  }
  const heap = findNumberDeep(report, ["heapUsedBytes", "usedBytes"]);
  if (heap !== undefined) {
    metrics.heap = heap;
  }
  const gcPause = findNumberDeep(report, [
    "gcTotalPauseMs",
    "totalPauseMs",
    "pauseTotalMs",
    "gcPauseMs",
  ]);
  if (gcPause !== undefined) {
    metrics.gcPause = gcPause;
  }
  return metrics;
}

/** Parse a threshold such as `10%`, `20MB`, `50ms` or a plain number */
export function parseThreshold(
  metric: GateMetricName,
  input: string,
): GateThreshold {
  const trimmed = input.trim();
  const match = /^(\d+(?:\.\d+)?)\s*([a-z%]+)?$/i.exec(trimmed);
  if (match === null) {
    throw new Error(`Invalid threshold '${input}'`);
  }
  const amount = Number.parseFloat(match[1] ?? "");
  const suffix = (match[2] ?? "").toLowerCase();

  if (metric === "cpu") {
    if (suffix === "" || suffix === "%") {
      return { metric, value: amount, unit: "%" };
    }
  }
  if (metric === "rss" || metric === "heap") {
    if (suffix === "") {
      return { metric, value: amount, unit: "B" };
    }
    const factor = BYTE_UNITS[suffix];
    if (factor !== undefined) {
      return { metric, value: amount * factor, unit: "B" };
    }
  }
  if (metric === "gcPause") {
    if (suffix === "") {
      return { metric, value: amount, unit: "ms" };
    }
    const factor = TIME_UNITS[suffix];
    if (factor !== undefined) {
      return { metric, value: amount * factor, unit: "ms" };
    }
  }
  if (metric === "threads" && (suffix === "" || suffix === "count")) {
    return { metric, value: amount, unit: "count" };
  }
  throw new Error(`Unsupported unit '${suffix}' for metric '${metric}'`);
}

/** Evaluate the gate for two reports */
export function evaluateGate(
  baseline: unknown,
  current: unknown,
  thresholds: GateThreshold[],
  ids: { baselineRunId: string; currentRunId: string },
): GateResult {
  const baselineMetrics = extractMetrics(baseline);
  const currentMetrics = extractMetrics(current);
  const metrics: GateMetricResult[] = [];
  const violations: Finding[] = [];

  for (const threshold of thresholds) {
    const base = baselineMetrics[threshold.metric];
    const curr = currentMetrics[threshold.metric];
    const delta = base === undefined || curr === undefined ? undefined : curr - base;
    const violated = delta !== undefined && delta > threshold.value;
    metrics.push({
      name: threshold.metric,
      baseline: base,
      current: curr,
      delta,
      threshold: threshold.value,
      unit: threshold.unit,
      violated,
    });
    if (violated) {
      violations.push({
        severity: "critical",
        code: `GATE_${threshold.metric.toUpperCase()}_REGRESSION`,
        message: `${threshold.metric} regressed by ${delta.toFixed(2)} ${threshold.unit} (limit ${threshold.value} ${threshold.unit})`,
      });
    }
  }

  return {
    pass: violations.length === 0,
    baselineRunId: ids.baselineRunId,
    currentRunId: ids.currentRunId,
    metrics,
    violations,
  };
}
