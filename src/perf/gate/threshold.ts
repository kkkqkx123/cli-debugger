/**
 * Regression gate
 *
 * Threshold parsing and pass/fail evaluation for CI.
 */

import type { Finding } from "../types/index.js";
import { extractUnifiedMetrics } from "./trend.js";
import type { GateMetricName } from "./trend.js";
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

/** Trend direction derived from first and last available values */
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

/** Runtimes with a managed heap where heapUsedBytes is meaningful */
export function extractMetrics(report: unknown): Partial<Record<GateMetricName, number>> {
  const unified = extractUnifiedMetrics(report, { fallback: true });
  const metrics: Partial<Record<GateMetricName, number>> = {};
  const cpu = unified.cpu.value;
  const rss = unified.rss.value;
  const heap = unified.heap.value;
  const gcPause = unified.gcPause.value;
  const threads = unified.threads.value;
  if (cpu !== undefined) {
    metrics.cpu = cpu;
  }
  if (rss !== undefined) {
    metrics.rss = rss;
  }
  if (heap !== undefined) {
    metrics.heap = heap;
  }
  if (gcPause !== undefined) {
    metrics.gcPause = gcPause;
  }
  if (threads !== undefined) {
    metrics.threads = threads;
  }
  return metrics;
}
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
        message: `${threshold.metric} regressed by ${(delta ?? 0).toFixed(2)} ${threshold.unit} (limit ${threshold.value} ${threshold.unit})`,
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