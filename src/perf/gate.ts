/**
 * Perf regression gate and unified trend metrics
 *
 * Compares metrics extracted from two runs (or report files) against
 * regression thresholds. Used by CI to fail a build when CPU, RSS, heap or
 * GC pause regress beyond an allowed delta.
 *
 * Unified metrics extend the gate with explicit units and sources so trend
 * and compare views can distinguish missing values from zero and explain
 * cross-runtime caliber differences.
 */

import type { Finding } from "./types.js";

/** Metric names supported by the gate */
export type GateMetricName = "cpu" | "rss" | "heap" | "gcPause" | "threads";

/** Unified trend metric names (gate set plus GC count) */
export type TrendMetricName = GateMetricName | "gcCount";

/** Availability of a unified metric */
export type UnifiedMetricStatus = "ok" | "missing" | "notApplicable";

/** Where a unified metric value came from */
export type UnifiedMetricSource =
  | "process"
  | "timeline"
  | "heap"
  | "gc"
  | "threads"
  | "snapshot"
  | "fallback";

/** A single unified metric with value, unit and source */
export interface UnifiedMetric {
  name: TrendMetricName;
  value: number | undefined;
  unit: string;
  source: UnifiedMetricSource;
  status: UnifiedMetricStatus;
  note?: string;
}

/** Full unified snapshot for one report */
export type UnifiedMetricSnapshot = Record<TrendMetricName, UnifiedMetric>;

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

/** Trend direction derived from first and last available values */
export type TrendDirection = "up" | "down" | "flat";

/** Aggregated statistics for one metric across runs */
export interface TrendStats {
  direction: TrendDirection;
  changeRate: number;
  first: number | undefined;
  last: number | undefined;
  available: number;
  missing: number;
  notApplicable: number;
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

/** Runtimes with a managed heap where heapUsedBytes is meaningful */
const MANAGED_HEAP_RUNTIMES = new Set(["jvm", "go", "python", "js", "dotnet", "ruby", "php"]);

/** Runtimes where GC pause and count apply */
const GC_APPLICABLE_RUNTIMES = new Set(["jvm", "go", "python", "js", "dotnet", "ruby", "php"]);

const TREND_METRICS: TrendMetricName[] = ["cpu", "rss", "heap", "gcPause", "gcCount", "threads"];

/** Canonical display unit for each trend metric */
export function unitForMetric(metric: TrendMetricName): string {
  switch (metric) {
    case "cpu":
      return "%";
    case "rss":
    case "heap":
      return "B";
    case "gcPause":
      return "ms";
    case "gcCount":
    case "threads":
      return "count";
  }
}

/** Whether heapUsedBytes applies to a runtime */
export function isManagedHeapRuntime(runtime: string | undefined): boolean {
  return runtime !== undefined && MANAGED_HEAP_RUNTIMES.has(runtime);
}

/** Whether GC pause and count apply to a runtime */
export function isGcApplicableRuntime(runtime: string | undefined): boolean {
  return runtime !== undefined && GC_APPLICABLE_RUNTIMES.has(runtime);
}

/** Human explanation of caliber differences for cross-runtime views */
export function caliberNoteFor(metric: TrendMetricName): string {
  switch (metric) {
    case "heap":
      return "managed heap uses heap used bytes; native targets use RSS and heap is not applicable";
    case "gcPause":
    case "gcCount":
      return "GC metrics apply to managed runtimes only; native targets report not applicable";
    case "rss":
      return "resident memory in bytes for every runtime";
    case "cpu":
      return "process CPU percent in the sampling window";
    case "threads":
      return "live thread or goroutine count";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Find the first matching numeric field anywhere in a report (fallback path only) */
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

function memorySection(report: unknown): Record<string, unknown> | undefined {
  if (!isRecord(report)) {
    return undefined;
  }
  const sections = report["sections"];
  if (isRecord(sections) && isRecord(sections["memory"])) {
    return sections["memory"];
  }
  const result = report["result"];
  if (isRecord(result)) {
    return memorySection(result);
  }
  return undefined;
}

function gcSection(report: unknown): Record<string, unknown> | undefined {
  if (!isRecord(report)) {
    return undefined;
  }
  const sections = report["sections"];
  if (isRecord(sections) && isRecord(sections["gc"])) {
    return sections["gc"];
  }
  const result = report["result"];
  if (isRecord(result)) {
    return gcSection(result);
  }
  return undefined;
}

function threadsSection(report: unknown): unknown {
  if (!isRecord(report)) {
    return undefined;
  }
  const sections = report["sections"];
  if (isRecord(sections) && sections["threads"] !== undefined) {
    return sections["threads"];
  }
  const result = report["result"];
  if (isRecord(result)) {
    return threadsSection(result);
  }
  return undefined;
}

function runtimeOfReport(report: unknown): string | undefined {
  if (!isRecord(report)) {
    return undefined;
  }
  const target = report["target"];
  if (isRecord(target) && typeof target["runtime"] === "string") {
    return target["runtime"];
  }
  const process = processSection(report);
  if (process !== undefined && typeof process["runtime"] === "string") {
    return process["runtime"];
  }
  const result = report["result"];
  if (isRecord(result)) {
    return runtimeOfReport(result);
  }
  return undefined;
}

function timelineLast(report: unknown): Record<string, unknown> | undefined {
  if (!isRecord(report)) {
    return undefined;
  }
  if (Array.isArray(report["timeline"])) {
    const timeline = report["timeline"];
    const last = timeline[timeline.length - 1];
    if (isRecord(last)) {
      return last;
    }
  }
  const result = report["result"];
  if (isRecord(result)) {
    return timelineLast(result);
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

function readMemoryHeapBytes(memory: Record<string, unknown> | undefined): number | undefined {
  if (memory === undefined) {
    return undefined;
  }
  const heapUsage = memory["heapUsage"];
  if (isRecord(heapUsage)) {
    const used = heapUsage["used"];
    if (typeof used === "number" && Number.isFinite(used)) {
      return used;
    }
  }
  for (const key of ["totalBytes", "heapUsedBytes", "usedBytes", "used", "heapUsed"]) {
    const value = memory[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function readGcPauseMs(gc: Record<string, unknown> | undefined): number | undefined {
  if (gc === undefined) {
    return undefined;
  }
  for (const key of ["totalPauseMs", "totalGcTimeMs", "totalPause", "pauseTotalMs"]) {
    const value = gc[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function readGcCount(gc: Record<string, unknown> | undefined): number | undefined {
  if (gc === undefined) {
    return undefined;
  }
  for (const key of ["totalGcCount", "totalCount", "count", "gcCount"]) {
    const value = gc[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function readThreadsCount(threads: unknown): number | undefined {
  if (threads === undefined) {
    return undefined;
  }
  if (typeof threads === "number" && Number.isFinite(threads)) {
    return threads;
  }
  if (Array.isArray(threads)) {
    return threads.length;
  }
  if (!isRecord(threads)) {
    return undefined;
  }
  const total = threads["total"];
  if (typeof total === "number" && Number.isFinite(total)) {
    return total;
  }
  const list = threads["threads"];
  if (Array.isArray(list)) {
    return list.length;
  }
  const goroutines = threads["goroutines"];
  if (Array.isArray(goroutines)) {
    return goroutines.length;
  }
  return undefined;
}

function missingMetric(
  name: TrendMetricName,
  source: UnifiedMetricSource,
  note?: string,
): UnifiedMetric {
  return {
    name,
    value: undefined,
    unit: unitForMetric(name),
    source,
    status: "missing",
    ...(note === undefined ? {} : { note }),
  };
}

function notApplicableMetric(name: TrendMetricName, note: string): UnifiedMetric {
  return {
    name,
    value: undefined,
    unit: unitForMetric(name),
    source: "process",
    status: "notApplicable",
    note,
  };
}

function okMetric(
  name: TrendMetricName,
  value: number,
  source: UnifiedMetricSource,
  note?: string,
): UnifiedMetric {
  return {
    name,
    value,
    unit: unitForMetric(name),
    source,
    status: "ok",
    ...(note === undefined ? {} : { note }),
  };
}

/**
 * Extract unified metrics with explicit units and sources.
 *
 * Priority order is process snapshot, timeline tail, then typed section
 * fields. Deep report search only runs when fallback is enabled so old
 * runs without snapshots still resolve.
 */
export function extractUnifiedMetrics(
  report: unknown,
  options: { fallback?: boolean } = {},
): UnifiedMetricSnapshot {
  const fallback = options.fallback !== false;
  const process = processSection(report);
  const timeline = timelineLast(report);
  const memory = memorySection(report);
  const gc = gcSection(report);
  const threadsDump = threadsSection(report);
  const runtime = runtimeOfReport(report);

  const cpu = readNumber(process, "cpuPercent") ?? readNumber(timeline, "cpuPercent");
  const rss = readNumber(process, "rssBytes") ?? readNumber(timeline, "rssBytes");
  const threads =
    readNumber(process, "threadCount") ??
    readNumber(timeline, "threadCount") ??
    readThreadsCount(threadsDump);
  const heapStrict = readMemoryHeapBytes(memory);
  const gcPauseStrict =
    readGcPauseMs(gc) ?? readNumber(timeline, "gcPauseMs") ?? readNumber(process, "gcPauseMs");
  const gcCountStrict =
    readGcCount(gc) ?? readNumber(timeline, "gcCount") ?? readNumber(process, "gcCount");

  const cpuSource: UnifiedMetricSource =
    readNumber(process, "cpuPercent") !== undefined
      ? "process"
      : readNumber(timeline, "cpuPercent") !== undefined
        ? "timeline"
        : "process";
  const rssSource: UnifiedMetricSource =
    readNumber(process, "rssBytes") !== undefined
      ? "process"
      : readNumber(timeline, "rssBytes") !== undefined
        ? "timeline"
        : "process";
  const threadsSource: UnifiedMetricSource =
    readNumber(process, "threadCount") !== undefined
      ? "process"
      : readNumber(timeline, "threadCount") !== undefined
        ? "timeline"
        : readThreadsCount(threadsDump) !== undefined
          ? "threads"
          : "process";
  const heapSource: UnifiedMetricSource = heapStrict !== undefined ? "heap" : "heap";
  const gcSource: UnifiedMetricSource =
    readGcPauseMs(gc) !== undefined || readGcCount(gc) !== undefined
      ? "gc"
      : readNumber(timeline, "gcPauseMs") !== undefined ||
          readNumber(timeline, "gcCount") !== undefined
        ? "timeline"
        : "gc";

  let heap: UnifiedMetric;
  if (heapStrict !== undefined) {
    heap = okMetric("heap", heapStrict, heapSource);
  } else if (!isManagedHeapRuntime(runtime)) {
    heap = notApplicableMetric("heap", caliberNoteFor("heap"));
  } else if (fallback) {
    const deep = findNumberDeep(report, ["heapUsedBytes", "usedBytes"]);
    heap =
      deep !== undefined
        ? okMetric("heap", deep, "fallback", "resolved by legacy fallback search")
        : missingMetric("heap", "heap");
  } else {
    heap = missingMetric("heap", "heap");
  }

  let gcPause: UnifiedMetric;
  if (gcPauseStrict !== undefined) {
    gcPause = okMetric("gcPause", gcPauseStrict, gcSource);
  } else if (!isGcApplicableRuntime(runtime)) {
    gcPause = notApplicableMetric("gcPause", caliberNoteFor("gcPause"));
  } else if (fallback) {
    const deep = findNumberDeep(report, [
      "gcTotalPauseMs",
      "totalPauseMs",
      "pauseTotalMs",
      "gcPauseMs",
    ]);
    gcPause =
      deep !== undefined
        ? okMetric("gcPause", deep, "fallback", "resolved by legacy fallback search")
        : missingMetric("gcPause", "gc");
  } else {
    gcPause = missingMetric("gcPause", "gc");
  }

  let gcCount: UnifiedMetric;
  if (gcCountStrict !== undefined) {
    gcCount = okMetric("gcCount", gcCountStrict, gcSource);
  } else if (!isGcApplicableRuntime(runtime)) {
    gcCount = notApplicableMetric("gcCount", caliberNoteFor("gcCount"));
  } else if (fallback) {
    const deep = findNumberDeep(report, ["totalGcCount", "gcCount"]);
    gcCount =
      deep !== undefined
        ? okMetric("gcCount", deep, "fallback", "resolved by legacy fallback search")
        : missingMetric("gcCount", "gc");
  } else {
    gcCount = missingMetric("gcCount", "gc");
  }

  return {
    cpu: cpu !== undefined ? okMetric("cpu", cpu, cpuSource) : missingMetric("cpu", cpuSource),
    rss: rss !== undefined ? okMetric("rss", rss, rssSource) : missingMetric("rss", rssSource),
    heap,
    gcPause,
    gcCount,
    threads:
      threads !== undefined
        ? okMetric("threads", threads, threadsSource)
        : missingMetric("threads", threadsSource),
  };
}

/** List all unified metric names in stable order */
export function unifiedMetricNames(): TrendMetricName[] {
  return [...TREND_METRICS];
}

/** Extract gate metrics from a checkup / diagnose / envelope report */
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

/** Compute direction and change rate while ignoring missing points */
export function computeTrendStats(values: Array<number | undefined>): TrendStats {
  let available = 0;
  let missing = 0;
  let first: number | undefined;
  let last: number | undefined;
  for (const value of values) {
    if (value === undefined) {
      missing += 1;
      continue;
    }
    available += 1;
    if (first === undefined) {
      first = value;
    }
    last = value;
  }
  const changeRate =
    first === undefined || last === undefined || first === 0
      ? 0
      : ((last - first) / Math.abs(first)) * 100;
  const direction: TrendDirection =
    available < 2 || Math.abs(changeRate) < 1 ? "flat" : changeRate > 0 ? "up" : "down";
  return { direction, changeRate, first, last, available, missing, notApplicable: 0 };
}

/** Compute trend statistics from unified metrics, counting notApplicable separately */
export function computeUnifiedTrendStats(metrics: UnifiedMetric[]): TrendStats {
  const values = metrics.map((entry) =>
    entry.status === "ok" ? entry.value : undefined,
  );
  const base = computeTrendStats(values);
  const notApplicable = metrics.filter((entry) => entry.status === "notApplicable").length;
  const missing = metrics.filter((entry) => entry.status === "missing").length;
  return { ...base, missing, notApplicable };
}

/** Format a unified metric for text tables (human-readable, missing-aware) */
export function formatUnifiedValue(metric: UnifiedMetric): string {
  if (metric.status === "notApplicable") {
    return "n/a";
  }
  if (metric.status === "missing" || metric.value === undefined) {
    return "n/a";
  }
  if (metric.name === "rss" || metric.name === "heap") {
    return formatBytesHuman(metric.value);
  }
  if (metric.name === "cpu") {
    return `${metric.value.toFixed(2)}%`;
  }
  if (metric.name === "gcPause") {
    return `${metric.value.toFixed(1)} ms`;
  }
  return String(metric.value);
}

/** Format a raw value with the metric unit for text tables */
export function formatMetricValue(metric: TrendMetricName, value: number | undefined): string {
  if (value === undefined) {
    return "n/a";
  }
  if (metric === "rss" || metric === "heap") {
    return formatBytesHuman(value);
  }
  if (metric === "cpu") {
    return `${value.toFixed(2)}%`;
  }
  if (metric === "gcPause") {
    return `${value.toFixed(1)} ms`;
  }
  return String(value);
}

function formatBytesHuman(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return String(value);
  }
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return index === 0 ? `${size} B` : `${size.toFixed(1)} ${units[index]}`;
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
