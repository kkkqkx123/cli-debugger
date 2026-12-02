/**
 * Shared Finding rule engine for checkup and composition reports
 *
 * Each rule maps a measured signal to a severity-coded Finding. Callers
 * may override thresholds and severities per rule code.
 */

import type { Finding } from "../types/index.js";

/** Signals available to the rule engine */
export interface RuleContext {
  heapUsedRatio?: number;
  gcPausePercent?: number;
  gcTotalPauseMs?: number;
  deadlocks?: number;
  blockedRatio?: number;
  unhandledCpu?: boolean;
  offCpuMs?: number;
  lockContentions?: number;
  ioWaitMs?: number;
  unknownRatio?: number;
}

/** Per-rule threshold and severity overrides */
export type RuleOverrides = Record<
  string,
  { threshold?: number; severity?: Finding["severity"] }
>;

interface Rule {
  code: string;
  defaultSeverity: Finding["severity"];
  defaultThreshold: number;
  evaluate(context: RuleContext, threshold: number): { hit: boolean; message: string; detail?: string };
}

const RULES: Rule[] = [
  {
    code: "HEAP_USED_HIGH",
    defaultSeverity: "critical",
    defaultThreshold: 0.9,
    evaluate: (context, threshold) => ({
      hit: (context.heapUsedRatio ?? 0) > threshold,
      message: `Heap usage is above ${Math.round(threshold * 100)}%`,
      detail: `ratio=${(context.heapUsedRatio ?? 0).toFixed(2)}`,
    }),
  },
  {
    code: "HEAP_NEAR_FULL",
    defaultSeverity: "warning",
    defaultThreshold: 0.7,
    evaluate: (context, threshold) => ({
      hit:
        (context.heapUsedRatio ?? 0) > threshold &&
        (context.heapUsedRatio ?? 0) <= 0.9,
      message: `Heap usage is above ${Math.round(threshold * 100)}%`,
      detail: `ratio=${(context.heapUsedRatio ?? 0).toFixed(2)}`,
    }),
  },
  {
    code: "GC_PAUSE_PERCENT_HIGH",
    defaultSeverity: "critical",
    defaultThreshold: 20,
    evaluate: (context, threshold) => ({
      hit: (context.gcPausePercent ?? 0) > threshold,
      message: `GC time share is above ${threshold}%`,
      detail: `pausePercent=${context.gcPausePercent ?? 0}`,
    }),
  },
  {
    code: "GC_PAUSE_LONG",
    defaultSeverity: "warning",
    defaultThreshold: 1000,
    evaluate: (context, threshold) => ({
      hit: (context.gcTotalPauseMs ?? 0) > threshold,
      message: `Total GC pause exceeds ${threshold}ms`,
      detail: `totalPauseMs=${context.gcTotalPauseMs ?? 0}`,
    }),
  },
  {
    code: "THREAD_DEADLOCK",
    defaultSeverity: "critical",
    defaultThreshold: 1,
    evaluate: (context, threshold) => ({
      hit: (context.deadlocks ?? 0) >= threshold,
      message: `Detected ${context.deadlocks ?? 0} deadlock(s)`,
    }),
  },
  {
    code: "THREAD_BLOCKED_HOT",
    defaultSeverity: "warning",
    defaultThreshold: 0.2,
    evaluate: (context, threshold) => ({
      hit: (context.blockedRatio ?? 0) > threshold,
      message: `Blocked threads exceed ${Math.round(threshold * 100)}%`,
      detail: `ratio=${(context.blockedRatio ?? 0).toFixed(2)}`,
    }),
  },
  {
    code: "CPU_SYMBOL_POOR",
    defaultSeverity: "info",
    defaultThreshold: 0.3,
    evaluate: (context, threshold) => ({
      hit: (context.unknownRatio ?? 0) > threshold,
      message: `Unknown symbols exceed ${Math.round(threshold * 100)}%`,
      detail: "Rebuild with -g or use debuginfod for symbolization.",
    }),
  },
  {
    code: "LOCK_CONTENTION",
    defaultSeverity: "warning",
    defaultThreshold: 10,
    evaluate: (context, threshold) => ({
      hit: (context.lockContentions ?? 0) > threshold,
      message: `Lock contentions exceed ${threshold}`,
      detail: `contentions=${context.lockContentions ?? 0}`,
    }),
  },
  {
    code: "OFFCPU_HIGH",
    defaultSeverity: "warning",
    defaultThreshold: 0.5,
    evaluate: (context, threshold) => {
      void threshold;
      return {
        hit: (context.offCpuMs ?? 0) > 0,
        message: "Off-CPU time is concentrated in a few stacks",
        detail: `totalOffCpuMs=${context.offCpuMs ?? 0}`,
      };
    },
  },
];

/** Evaluate all rules against measured signals */
export function evaluateRules(
  context: RuleContext,
  overrides: RuleOverrides = {},
): Finding[] {
  const findings: Finding[] = [];
  for (const rule of RULES) {
    const override = overrides[rule.code];
    const threshold = override?.threshold ?? rule.defaultThreshold;
    const severity = override?.severity ?? rule.defaultSeverity;
    const result = rule.evaluate(context, threshold);
    if (result.hit) {
      findings.push({
        severity,
        code: rule.code,
        message: result.message,
        ...(result.detail === undefined ? {} : { detail: result.detail }),
      });
    }
  }
  return findings;
}
