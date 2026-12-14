/**
 * Continuous perf watch
 *
 * Samples process-level signals at a fixed interval and emits timeline
 * points plus alert evaluations. It reuses SystemProbe and GcMonitor; no new
 * sampler is introduced.
 */

import type { PerfConfig } from "../../types/config.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { PerfTarget } from "../types/index.js";
import { SystemProbe } from "../analysis/system.js";
import { GcMonitor } from "../analysis/gc.js";
import type { TimelinePoint } from "../diagnostics/diagnose.js";
import type { Degradation } from "../types/index.js";
import { PerfError, PerfErrorCode } from "../errors.js";

/** Alert trigger */
export interface WatchAlert {
  expression: string;
  at: number;
  value: number;
}

/** Watch result */
export interface PerfWatchResult {
  points: TimelinePoint[];
  alerts: WatchAlert[];
  degradations: Degradation[];
  cancelled: boolean;
  /** Normal end cause: duration budget, point limit, cancel or completed */
  reason?: string;
  /** Where sampling ran */
  execution?: "local" | "daemon";
}

/** External sampling executor (daemon target-host sampling) */
export interface PerfWatchExecutor {
  watch(target: PerfTarget, options: PerfWatchOptions): Promise<PerfWatchResult>;
}

/** Options for runWatch */
export interface PerfWatchOptions {
  signals?: string[];
  intervalMs?: number;
  durationMs?: number;
  maxPoints?: number;
  alerts?: string[];
  config?: Partial<PerfConfig>;
  /** Command runner for daemon execution */
  runner?: ExternalCommandRunner;
  signal?: AbortSignal;
  onPoint?: (point: TimelinePoint) => void;
  /** When set, sampling runs through this executor instead of locally */
  executor?: PerfWatchExecutor;
}

interface AlertRule {
  expression: string;
  metric: string;
  operator: ">" | ">=" | "<" | "<=";
  value: number;
}

const SIGNAL_ALIASES: Record<string, keyof TimelinePoint> = {
  cpu: "cpuPercent",
  rss: "rssBytes",
  pss: "pssBytes",
  threads: "threadCount",
  threadcount: "threadCount",
  gc: "gcPauseMs",
  gcpause: "gcPauseMs",
  ioread: "ioReadBytes",
  iowrite: "ioWriteBytes",
};

/** Signals accepted by continuous sampling (lowercase) */
export const SUPPORTED_WATCH_SIGNALS: readonly string[] = Object.keys(SIGNAL_ALIASES);

/** Normalize and validate a signal list; throws on unknown or empty */
export function normalizeWatchSignals(signals: unknown): string[] {
  const list = Array.isArray(signals) ? signals.map((entry) => String(entry).trim().toLowerCase()).filter((entry) => entry !== "") : ["cpu", "rss", "threads"];
  if (list.length === 0) {
    throw new PerfError(PerfErrorCode.InvalidInput, "Watch signals cannot be empty");
  }
  for (const entry of list) {
    if (!(entry in SIGNAL_ALIASES)) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Unsupported watch signal '${entry}'. Use one of: ${SUPPORTED_WATCH_SIGNALS.join(", ")}.`,
      );
    }
  }
  return list;
}

/** Requested presentation for continuous watch output */
export type WatchPresentation = "tui" | "text" | "json-lines";

/** Inputs for deciding between interactive and fallback watch output */
export interface WatchPresentationRequest {
  tuiRequested: boolean;
  jsonLines: boolean;
  stdoutIsTTY: boolean;
  ci?: boolean;
}

/** Decide whether the interactive timeline may be used; pipes, CI and json-lines force fallback */
export function decideWatchPresentation(request: WatchPresentationRequest): WatchPresentation {
  if (request.tuiRequested === true && request.jsonLines !== true && request.stdoutIsTTY === true && request.ci !== true) {
    return "tui";
  }
  return request.jsonLines === true ? "json-lines" : "text";
}

/** True when the interactive timeline should be shown instead of line output */
export function shouldUseTui(request: WatchPresentationRequest): boolean {
  return decideWatchPresentation(request) === "tui";
}

/** Single-line stderr hint emitted when --tui falls back to line output */
export function watchTuiFallbackHint(presentation: WatchPresentation): string {
  return `watch --tui unavailable in non-interactive output; falling back to ${presentation} output`;
}

/** Read a single numeric signal from a point by signal name; undefined when missing */
export function watchPointValue(point: TimelinePoint, signal: string): number | undefined {
  const key = SIGNAL_ALIASES[signal.trim().toLowerCase()];
  if (key === undefined) {
    return undefined;
  }
  const value = point[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Per-signal aggregate for sparkline and status rendering (read-only over cached points) */
export interface WatchSignalSummary {
  signal: string;
  field: keyof TimelinePoint;
  available: boolean;
  count: number;
  min: number | undefined;
  max: number | undefined;
  last: number | undefined;
}

/** Keep only the requested signals (plus t); never mutates the input points */
export function filterWatchPoints(points: TimelinePoint[], signals: unknown): TimelinePoint[] {
  const wanted = new Set(normalizeWatchSignals(signals).map((entry) => SIGNAL_ALIASES[entry] as keyof TimelinePoint));
  return points.map((point) => {
    const kept: TimelinePoint = { t: point.t };
    for (const field of wanted) {
      const value = point[field];
      if (typeof value === "number") {
        (kept as unknown as Record<string, unknown>)[field as string] = value;
      }
    }
    if (typeof point.note === "string") {
      kept.note = point.note;
    }
    return kept;
  });
}

/** Aggregate min/max/last per requested signal without touching sampling semantics */
export function summarizeWatchPoints(points: TimelinePoint[], signals: unknown): WatchSignalSummary[] {
  const normalized = normalizeWatchSignals(signals);
  return normalized.map((signal) => {
    const field = SIGNAL_ALIASES[signal] as keyof TimelinePoint;
    let min: number | undefined;
    let max: number | undefined;
    let last: number | undefined;
    let count = 0;
    for (const point of points) {
      const value = point[field];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        continue;
      }
      count += 1;
      last = value;
      min = min === undefined ? value : Math.min(min, value);
      max = max === undefined ? value : Math.max(max, value);
    }
    return { signal, field, available: count > 0, count, min, max, last };
  });
}

const SPARK_LEVELS = ["\u2581", "\u2582", "\u2583", "\u2584", "\u2585", "\u2586", "\u2587", "\u2588"];

/** Render a compact sparkline with block characters; empty input yields an unavailable marker */
export function renderWatchSparkline(values: number[], width = 30): string {
  const finite = values.filter((value) => Number.isFinite(value));
  if (finite.length === 0) {
    return "(unavailable)";
  }
  const capped = width > 0 && finite.length > width ? finite.slice(finite.length - width) : finite;
  const min = Math.min(...capped);
  const max = Math.max(...capped);
  if (max === min) {
    return (SPARK_LEVELS[3] ?? "_").repeat(capped.length);
  }
  return capped.map((value) => {
    const ratio = (value - min) / (max - min);
    const index = Math.min(SPARK_LEVELS.length - 1, Math.max(0, Math.floor(ratio * SPARK_LEVELS.length)));
    return SPARK_LEVELS[index] ?? "_";
  }).join("");
}

/** One-line status for the fixed TUI header: target, elapsed/budget, points and alerts */
export function formatWatchStatusLine(input: { targetLabel: string; elapsedMs: number; budgetMs: number; points: number; alerts: number }): string {
  const elapsed = Math.max(0, Math.round(input.elapsedMs / 1000));
  const budget = Math.max(0, Math.round(input.budgetMs / 1000));
  return `${input.targetLabel} ${elapsed}s/${budget}s points=${input.points} alerts=${input.alerts}`;
}

/** Evaluate alert expressions against a single point for live TUI event display */
export function checkWatchPointAlerts(point: TimelinePoint, alertExpressions: string[]): WatchAlert[] {
  const fired: WatchAlert[] = [];
  for (const expression of alertExpressions) {
    let rule: AlertRule;
    try {
      rule = parseAlert(expression);
    } catch {
      continue;
    }
    const value = metricValue(point, rule.metric);
    if (value !== undefined && violated(rule, value)) {
      fired.push({ expression, at: point.t, value });
    }
  }
  return fired;
}

/** Validate alert expressions; throws on the first invalid entry */
export function assertValidWatchAlerts(alerts: unknown): string[] {
  const list = Array.isArray(alerts) ? alerts.map((entry) => String(entry)) : [];
  for (const entry of list) {
    parseAlert(entry);
  }
  return list;
}

const UNIT_FACTORS: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  kib: 1024,
  mib: 1024 * 1024,
  gib: 1024 * 1024 * 1024,
  ms: 1,
  s: 1000,
};

function parseAlert(expression: string): AlertRule {
  const match = /^(\w+)\s*(>=|<=|>|<)\s*(\d+(?:\.\d+)?)\s*([a-z%]+)?$/i.exec(
    expression.trim(),
  );
  if (match === null) {
    throw new Error(
      `Invalid alert '${expression}'. Use <metric> <op> <number><unit>, e.g. rss>2GB.`,
    );
  }
  const metric = (match[1] ?? "").toLowerCase();
  const operator = match[2] as AlertRule["operator"];
  const amount = Number.parseFloat(match[3] ?? "");
  const unit = (match[4] ?? "").toLowerCase();
  const factor = unit === "%" ? 1 : UNIT_FACTORS[unit] ?? 1;
  return { expression, metric, operator, value: amount * factor };
}

function metricValue(point: TimelinePoint, metric: string): number | undefined {
  const key = SIGNAL_ALIASES[metric];
  if (key !== undefined) {
    const value = point[key];
    return typeof value === "number" ? value : undefined;
  }
  return undefined;
}

function violated(rule: AlertRule, value: number): boolean {
  switch (rule.operator) {
    case ">":
      return value > rule.value;
    case ">=":
      return value >= rule.value;
    case "<":
      return value < rule.value;
    case "<=":
      return value <= rule.value;
  }
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal !== undefined) {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/** Sample the target until the duration elapses, the point limit is hit or aborted */
export async function runWatch(
  target: PerfTarget,
  options: PerfWatchOptions = {},
): Promise<PerfWatchResult> {
  const signals = normalizeWatchSignals(options.signals);
  const alertExpressions = assertValidWatchAlerts(options.alerts);
  if (options.executor !== undefined) {
    const { executor, ...rest } = options;
    return executor.watch(target, { ...rest, signals, alerts: alertExpressions });
  }
  const intervalMs = options.intervalMs ?? 1000;
  if (!Number.isFinite(intervalMs) || intervalMs < 500) {
    throw new Error("Watch interval must be at least 500ms");
  }
  const durationMs = options.durationMs ?? 60_000;
  if (durationMs > 10 * 60_000) {
    throw new Error("Watch duration must be 10 minutes or less");
  }
  const maxPoints = options.maxPoints ?? 10_000;
  const useGc = signals.some((entry) => entry === "gc" || entry === "gcpause");
  const rules = alertExpressions.map(parseAlert);

  const system = new SystemProbe({
    ...(options.config === undefined ? {} : { config: options.config }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  const gc = useGc && target.runtime === "jvm"
    ? new GcMonitor({
        ...(options.config === undefined ? {} : { config: options.config }),
        ...(options.runner === undefined ? {} : { runner: options.runner }),
      })
    : undefined;
  const degradations: Degradation[] = [];
  if (useGc && gc === undefined) {
    degradations.push({
      capability: "gc",
      reason: `GC sampling is only available for JVM targets (runtime: ${target.runtime})`,
    });
  }

  const points: TimelinePoint[] = [];
  const alerts: WatchAlert[] = [];
  const startedAt = Date.now();
  let cancelled = false;

  while (Date.now() - startedAt < durationMs && points.length < maxPoints) {
    if (options.signal?.aborted === true) {
      cancelled = true;
      break;
    }
    const t = Date.now() - startedAt;
    const point: TimelinePoint = { t };
    try {
      const snapshot = await system.snapshot(target);
      point.cpuPercent = snapshot.cpuPercent;
      point.rssBytes = snapshot.rssBytes;
      if (snapshot.pssBytes !== undefined) {
        point.pssBytes = snapshot.pssBytes;
      }
      point.threadCount = snapshot.threadCount;
      if (snapshot.ioReadBytes !== undefined) {
        point.ioReadBytes = snapshot.ioReadBytes;
      }
      if (snapshot.ioWriteBytes !== undefined) {
        point.ioWriteBytes = snapshot.ioWriteBytes;
      }
    } catch (error) {
      degradations.push({
        capability: "process",
        reason: error instanceof Error ? error.message : "Process snapshot failed",
      });
    }
    if (gc !== undefined) {
      try {
        const sample = await gc.sampleOnce(target);
        const record = sample as unknown as Record<string, unknown>;
        const pause = record["totalPauseMs"] ?? record["gcPauseMs"] ?? record["pauseMs"];
        if (typeof pause === "number") {
          point.gcPauseMs = pause;
        }
      } catch (error) {
        degradations.push({
          capability: "gc",
          reason: error instanceof Error ? error.message : "GC sample failed",
        });
      }
    }
    points.push(point);
    options.onPoint?.(point);
    for (const rule of rules) {
      const value = metricValue(point, rule.metric);
      if (value !== undefined && violated(rule, value)) {
        alerts.push({ expression: rule.expression, at: point.t, value });
      }
    }
    if (points.length >= maxPoints || Date.now() - startedAt >= durationMs) {
      break;
    }
    await delay(intervalMs, options.signal);
  }

  let reason = "completed";
  if (cancelled) {
    reason = "cancelled";
  } else if (points.length >= maxPoints) {
    reason = "maxPoints";
  } else if (Date.now() - startedAt >= durationMs) {
    reason = "duration";
  }
  return { points, alerts, degradations, cancelled, reason, execution: "local" };
}
