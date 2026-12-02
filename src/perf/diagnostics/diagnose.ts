/**
 * Diagnose orchestration
 *
 * Runs a checkup with scenario-specific budgets, derives a verdict from the
 * findings and offers concrete next actions. This reuses the existing
 * checkup implementation; it does not duplicate any sampler.
 */

import type { PerfConfig } from "../../types/config.js";
import { createRunId, PERF_SCHEMA_VERSION } from "../schema.js";
import type {
  Degradation,
  Finding,
  PerfArtifact,
  PerfTarget,
} from "../types/index.js";
import type { CheckupReport } from "../types/index.js";
import { performanceCheckup } from "../compose/checkup/index.js";
import { nextActionsFor, type NextAction } from "./actions.js";
import { resolveScenario, type DiagnoseScenario } from "./scenarios.js";

/** A single timeline sample */
export interface TimelinePoint {
  t: number;
  cpuPercent?: number;
  rssBytes?: number;
  pssBytes?: number;
  threadCount?: number;
  gcPauseMs?: number;
  gcCount?: number;
  ioReadBytes?: number;
  ioWriteBytes?: number;
  note?: string;
}

/** Verdict kinds */
export type VerdictKind =
  | "cpu-bound"
  | "memory-growth"
  | "gc-pressure"
  | "lock-contention"
  | "io-wait"
  | "deadlock"
  | "healthy"
  | "unknown";

/** Diagnose verdict */
export interface DiagnoseVerdict {
  kind: VerdictKind;
  confidence: number;
  summary: string;
}

/** Diagnose report */
export interface DiagnoseReport {
  schemaVersion: number;
  runId: string;
  target: PerfTarget;
  scenario: DiagnoseScenario;
  startedAt: string;
  durationMs: number;
  timeline: TimelinePoint[];
  findings: Finding[];
  verdict: DiagnoseVerdict;
  nextActions: NextAction[];
  degradations: Degradation[];
  artifacts: PerfArtifact[];
  sections?: CheckupReport["sections"];
}

/** Options for runDiagnose */
export interface DiagnoseOptions {
  scenario?: string;
  durationMs?: number;
  config?: Partial<PerfConfig>;
}

function verdictFor(findings: Finding[], cpuPercent: number): DiagnoseVerdict {
  const has = (prefix: string): boolean => findings.some((entry) => entry.code.startsWith(prefix));
  const critical = findings.some((entry) => entry.severity === "critical");

  if (has("THREAD_DEADLOCK")) {
    return {
      kind: "deadlock",
      confidence: 0.9,
      summary: "A thread deadlock was detected; stacks should be captured next.",
    };
  }
  if (has("GC_PAUSE")) {
    return {
      kind: "gc-pressure",
      confidence: 0.8,
      summary: "GC pause time is high enough to affect latency.",
    };
  }
  if (has("HEAP_")) {
    return {
      kind: "memory-growth",
      confidence: 0.75,
      summary: "Heap usage is elevated; compare two samples to confirm growth.",
    };
  }
  if (has("LOCK_CONTENTION")) {
    return {
      kind: "lock-contention",
      confidence: 0.7,
      summary: "Lock contention is above the configured threshold.",
    };
  }
  if (has("OFFCPU_")) {
    return {
      kind: "io-wait",
      confidence: 0.6,
      summary: "Threads spend significant time off-CPU; inspect waiting stacks.",
    };
  }
  if (cpuPercent >= 80) {
    return {
      kind: "cpu-bound",
      confidence: critical ? 0.8 : 0.65,
      summary: `Process CPU is ${cpuPercent.toFixed(1)}%; a CPU profile is the next step.`,
    };
  }
  if (findings.length === 0) {
    return {
      kind: "healthy",
      confidence: 0.6,
      summary: "No rule violations were detected in this sampling window.",
    };
  }
  return {
    kind: "unknown",
    confidence: 0.4,
    summary: "Findings were produced but do not map to a single verdict.",
  };
}

/** Extract GC pause and count from checkup sections for timeline coverage */
export function gcTimelineFields(sections: CheckupReport["sections"]): {
  gcPauseMs?: number;
  gcCount?: number;
} {
  const gc = sections.gc as
    | { totalPauseMs?: number; totalGcTimeMs?: number; totalGcCount?: number }
    | undefined;
  if (gc === undefined || typeof gc !== "object") {
    return {};
  }
  const pause =
    typeof gc.totalPauseMs === "number"
      ? gc.totalPauseMs
      : typeof gc.totalGcTimeMs === "number"
        ? gc.totalGcTimeMs
        : undefined;
  const count = typeof gc.totalGcCount === "number" ? gc.totalGcCount : undefined;
  return {
    ...(pause === undefined ? {} : { gcPauseMs: pause }),
    ...(count === undefined ? {} : { gcCount: count }),
  };
}

/** Run a one-shot diagnosis for a target */
export async function runDiagnose(
  target: PerfTarget,
  options: DiagnoseOptions = {},
): Promise<DiagnoseReport> {
  const plan = resolveScenario(options.scenario);
  const startedAt = new Date();
  const checkup = await performanceCheckup(
    target,
    {
      cpuDurationMs: options.durationMs ?? plan.cpuDurationMs,
      gcDurationMs: plan.gcDurationMs,
      gcIntervalMs: plan.gcIntervalMs,
      includeCpuProfile: plan.includeCpuProfile,
    },
    options.config === undefined ? {} : { config: options.config },
  );
  const durationMs = Date.now() - startedAt.getTime();
  const process = checkup.sections.process;
  const gcFields = gcTimelineFields(checkup.sections);
  const timeline: TimelinePoint[] = [
    {
      t: 0,
      cpuPercent: process.cpuPercent,
      rssBytes: process.rssBytes,
      ...(process.pssBytes === undefined ? {} : { pssBytes: process.pssBytes }),
      threadCount: process.threadCount,
      ...(process.ioReadBytes === undefined ? {} : { ioReadBytes: process.ioReadBytes }),
      ...(process.ioWriteBytes === undefined ? {} : { ioWriteBytes: process.ioWriteBytes }),
      ...gcFields,
    },
  ];
  const verdict = verdictFor(checkup.findings, process.cpuPercent);
  const nextActions = nextActionsFor(checkup.findings, target);

  return {
    schemaVersion: PERF_SCHEMA_VERSION,
    runId: createRunId(startedAt),
    target,
    scenario: plan.name,
    startedAt: startedAt.toISOString(),
    durationMs,
    timeline,
    findings: checkup.findings,
    verdict,
    nextActions,
    degradations: checkup.degradations,
    artifacts: [],
    sections: checkup.sections,
  };
}
