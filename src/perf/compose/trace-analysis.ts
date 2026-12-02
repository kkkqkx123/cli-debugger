/**
 * traceAnalysis composition — Go runtime/trace scheduling analysis
 */

import type { PerfConfig } from "../../types/config.js";
import type { Finding, PerfTarget, TraceAnalysisResult } from "../types/index.js";

/** Options for traceAnalysis */
export interface TraceAnalysisComposeOptions {
  durationMs?: number;
  file?: string;
}

/** Go execution-trace analysis with goroutine / IO / GC findings */
export async function traceAnalysis(
  target: PerfTarget,
  options: TraceAnalysisComposeOptions = {},
  deps: { config?: Partial<PerfConfig> } = {},
): Promise<TraceAnalysisResult> {
  const config = deps.config ?? {};
  const { GoTraceProfiler } = await import("../profilers/go-trace.js");
  const profiler = new GoTraceProfiler({ config });
  const summary =
    options.file !== undefined
      ? await profiler.analyze(options.file)
      : await profiler.trace(target, { durationMs: options.durationMs ?? 5000 });
  const findings: Finding[] = [];

  if (summary.goroutines.max > 10000) {
    findings.push({
      severity: "warning",
      code: "GOROUTINE_LEAK",
      message: `Trace shows ${summary.goroutines.max} peak goroutines`,
    });
  }
  if (summary.gc.count > 0 && summary.durationMs > 0) {
    const pausePercent = (summary.gc.totalPauseMs / summary.durationMs) * 100;
    if (pausePercent > 10) {
      findings.push({ severity: "warning", code: "GC_FREQUENT", message: `Trace GC time share is ${pausePercent.toFixed(1)}%` });
    }
  }
  const topBlock = summary.blocking[0];
  if (topBlock !== undefined && summary.durationMs > 0 && topBlock.totalMs / summary.durationMs > 0.3) {
    findings.push({
      severity: "warning",
      code: "IO_WAIT_HIGH",
      message: `Trace blocked on ${topBlock.reason} for ${topBlock.totalMs.toFixed(1)}ms`,
    });
  }

  return { summary, findings };
}
