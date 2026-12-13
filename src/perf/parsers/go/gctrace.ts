/**
 * Go GODEBUG gctrace parser
 *
 * The go.gctrace capability wraps the user command with
 * `GODEBUG=gctrace=1`; the runtime then emits one line per GC cycle to
 * stderr, e.g.:
 *
 *   gc 3 @2.012s 2%: 0.018+1.3+0.022 ms clock, 0.20+1.1/2.4/0+0.17 ms cpu, 5->6->2 MB, 6 MB goal, 8 P
 *
 * Each line yields one GC event. The STW pause of a cycle is the sum of
 * the sweep-termination and mark-termination clock phases (first and
 * last of the `a+b+c` triple); the concurrent mark phase (b) is not a
 * stop-the-world pause. The trailing `P%` is the cumulative GC CPU share
 * reported by the runtime, and the last line wins because it reflects
 * the whole run.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { Finding, GcAnalysisResult, PerfRuntime } from "../../types/index.js";

export interface GctraceEvent {
  /** Cycle number reported by the runtime */
  cycle: number;
  /** Seconds since process start when the cycle began */
  atSeconds: number;
  /** Cumulative GC CPU share percentage from the runtime */
  percent: number;
  /** Wall-clock milliseconds of the three GC phases (sweep + mark + term) */
  sweepMs: number;
  markMs: number;
  termMs: number;
  /** Heap size before / after / live target in MB */
  heapBeforeMb: number;
  heapAfterMb: number;
  heapLiveMb: number;
}

const GCTRACE_LINE =
  /^gc\s+(\d+)\s+@([\d.]+)s\s+(\d+)%:\s+([\d.]+)\+([\d.]+)\+([\d.]+)\s+ms clock,\s+[\d./+]+\s+ms cpu,\s+([\d.]+)->([\d.]+)->([\d.]+)\s+MB/;

/** Extract GC events from GODEBUG=gctrace=1 stderr output */
export function parseGctraceEvents(stderr: string): GctraceEvent[] {
  const events: GctraceEvent[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    const match = GCTRACE_LINE.exec(line.trim());
    if (match === null) {
      continue;
    }
    const [cycle, atSeconds, percent, sweepMs, markMs, termMs, heapBeforeMb, heapAfterMb, heapLiveMb] =
      match.slice(1).map(Number);
    if (cycle === undefined || !Number.isFinite(cycle)) {
      continue;
    }
    events.push({
      cycle,
      atSeconds: atSeconds ?? 0,
      percent: percent ?? 0,
      sweepMs: sweepMs ?? 0,
      markMs: markMs ?? 0,
      termMs: termMs ?? 0,
      heapBeforeMb: heapBeforeMb ?? 0,
      heapAfterMb: heapAfterMb ?? 0,
      heapLiveMb: heapLiveMb ?? 0,
    });
  }
  return events;
}

/** Parse gctrace output into a GcAnalysisResult */
export function parseGctrace(stderr: string, runtime: PerfRuntime = "go"): GcAnalysisResult {
  const events = parseGctraceEvents(stderr);
  if (events.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "GODEBUG=gctrace=1 produced no gc trace lines",
      [
        "The process may have finished before any GC cycle ran.",
        "Run a workload long enough to trigger at least one GC (or set GOGC lower).",
      ],
    );
  }
  const pauses = events.map((event) => event.sweepMs + event.termMs);
  const totalPauseMs = pauses.reduce((sum, pause) => sum + pause, 0);
  const avgPauseMs = totalPauseMs / pauses.length;
  const maxPauseMs = Math.max(...pauses);
  const pausePercent = events[events.length - 1]?.percent ?? 0;

  const findings: Finding[] = [];
  if (pausePercent > 20) {
    findings.push({
      severity: "critical",
      code: "GC_PAUSE_PERCENT_HIGH",
      message: `GC CPU share is ${pausePercent}%`,
      detail: "Consider reducing allocation rate or raising GOGC.",
    });
  } else if (pausePercent > 10) {
    findings.push({
      severity: "warning",
      code: "GC_PAUSE_PERCENT_ELEVATED",
      message: `GC CPU share is ${pausePercent}%`,
    });
  }
  if (maxPauseMs > 10) {
    findings.push({
      severity: "warning",
      code: "GC_STW_LONG",
      message: `Longest STW pause is ${maxPauseMs.toFixed(3)} ms`,
      detail: "STW pauses above 10 ms can affect latency-sensitive workloads.",
    });
  }
  findings.push({
    severity: "info",
    code: "GC_SUMMARY",
    message: `${events.length} GC cycles, heap live ${events[events.length - 1]?.heapLiveMb ?? 0} MB`,
  });

  return {
    runtime,
    totalGcCount: events.length,
    totalPauseMs,
    avgPauseMs,
    maxPauseMs,
    pausePercent,
    findings,
  };
}
