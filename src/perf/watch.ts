/**
 * Continuous perf watch
 *
 * Samples process-level signals at a fixed interval and emits timeline
 * points plus alert evaluations. It reuses SystemProbe and GcMonitor; no new
 * sampler is introduced.
 */

import type { PerfConfig } from "../types/config.js";
import type { PerfTarget } from "./types.js";
import { SystemProbe } from "./api/system.js";
import { GcMonitor } from "./api/gc.js";
import type { TimelinePoint } from "./diagnostics/diagnose.js";
import type { Degradation } from "./types.js";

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
    throw new Error("Watch signals cannot be empty");
  }
  for (const entry of list) {
    if (!(entry in SIGNAL_ALIASES)) {
      throw new Error(`Unsupported watch signal '${entry}'. Use one of: ${SUPPORTED_WATCH_SIGNALS.join(", ")}.`);
    }
  }
  return list;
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

  const system = new SystemProbe(options.config === undefined ? {} : { config: options.config });
  const gc = useGc && target.runtime === "jvm" ? new GcMonitor(options.config === undefined ? {} : { config: options.config }) : undefined;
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
