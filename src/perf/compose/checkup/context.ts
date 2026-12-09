/**
 * Checkup rule context
 *
 * Degradation helpers and rule engine input building.
 */

import type { PerfConfig } from "../../../types/config.js";
import type { ExternalCommandRunner } from "../../runners/runner.js";
import type { CheckupReport, Degradation, Finding } from "../../types/index.js";
import type { RuleContext } from "../rules.js";

/** Options for performanceCheckup */
export interface CheckupOptions {
  cpuDurationMs?: number;
  gcDurationMs?: number;
  gcIntervalMs?: number;
  includeCpuProfile?: boolean;
  outputFile?: string;
  format?: "json" | "markdown";
  ruleOverrides?: Record<string, { threshold?: number; severity?: Finding["severity"] }>;
  timeout?: number;
}

export interface CheckupDeps {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

export function degradation(
  capability: string,
  reason: string,
  suggestion?: string,
): Degradation {
  return {
    capability,
    reason,
    ...(suggestion === undefined ? {} : { suggestion }),
  };
}

/** Build rule engine input from collected sections */
export function buildRuleContext(report: CheckupReport): RuleContext {  const sections = report.sections;
  const memory = sections.memory as
    | { heapUsage?: { used: number; max: number } }
    | { totalBytes?: number }
    | undefined;
  let heapUsedRatio: number | undefined;
  if (
    memory !== undefined &&
    typeof memory === "object" &&
    "heapUsage" in memory &&
    memory.heapUsage !== undefined
  ) {
    const usage = memory.heapUsage as { used: number; max: number };
    if (usage.max > 0) {
      heapUsedRatio = usage.used / usage.max;
    }
  }
  const gc = sections.gc as
    | { totalPauseMs?: number; totalGcCount?: number; pausePercent?: number }
    | undefined;
  const threads = sections.threads as
    | { threads?: Array<{ state: string }>; deadlocks?: unknown[]; total?: number }
    | Array<{ state?: string }>
    | undefined;
  const lock = sections.lock;
  const io = sections.io;
  const cpu = sections.cpu;
  const offCpu = sections.offCpu;
  return {
    heapUsedRatio,
    gcPausePercent:
      gc !== undefined && "pausePercent" in gc
        ? (gc.pausePercent as number | undefined)
        : undefined,
    gcTotalPauseMs:
      gc !== undefined && "totalPauseMs" in gc
        ? (gc.totalPauseMs as number | undefined)
        : undefined,
    deadlocks:
      Array.isArray(threads) || threads === undefined
        ? (lock?.deadlocks.length ?? 0)
        : ((threads.deadlocks as unknown[] | undefined)?.length ?? 0) +
          ((lock?.deadlocks.length ?? 0) > 0 ? lock?.deadlocks.length ?? 0 : 0),
    blockedRatio: blockedRatioOf(threads),
    unhandledCpu: cpu === undefined,
    offCpuMs: offCpu?.totalOffCpuMs,
    lockContentions: lock?.contentions.length,
    ioWaitMs: io === undefined ? undefined : io.durationMs,
    unknownRatio:
      cpu === undefined
        ? undefined
        : cpu.sampleCount === 0
          ? 0
          : cpu.hotSpots
              .filter((entry) => /unknown|0x[0-9a-f]+/i.test(entry.symbol))
              .reduce((sum, entry) => sum + entry.percentage, 0) / 100,
  };
}

function blockedRatioOf(
  threads:
    | { threads?: Array<{ state: string }>; deadlocks?: unknown[] }
    | Array<{ state?: string }>
    | undefined,
): number | undefined {
  const list = Array.isArray(threads) ? threads : threads?.threads;
  if (list === undefined || list.length === 0) {
    return undefined;
  }
  const blocked = list.filter((entry) => entry.state === "BLOCKED").length;
  return blocked / list.length;
}
