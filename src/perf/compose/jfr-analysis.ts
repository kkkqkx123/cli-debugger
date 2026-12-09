/**
 * jfrAnalysis composition — JFR event aggregation for JVM targets
 */

import type { PerfComposeDeps } from "./deps.js";
import type { Finding, JfrAnalysisResult, PerfTarget } from "../types/index.js";

/** Options for jfrAnalysis */
export interface JfrAnalysisComposeOptions {
  durationMs?: number;
  file?: string;
  include?: Array<"gc" | "compilation" | "threads" | "exceptions" | "locks">;
  /** JMX credential override for remote targets (env fallback) */
  jmxUser?: string;
  jmxPassword?: string;
  settings?: string;
}

/** JFR event analysis with GC / JIT / thread findings */
export async function jfrAnalysis(
  target: PerfTarget,
  options: JfrAnalysisComposeOptions = {},
  deps: PerfComposeDeps = {},
): Promise<JfrAnalysisResult> {
  const config = deps.config ?? {};
  const runner = deps.runner;
  const { JvmProfiler } = await import("../profilers/jvm.js");
  const profiler = new JvmProfiler({ config, ...(runner === undefined ? {} : { runner }) });
  const summary =
    options.file !== undefined
      ? await profiler.jfrFromFile(options.file)
      : await profiler.jfr(target, {
          durationMs: options.durationMs ?? 15000,
          ...(options.settings === undefined ? {} : { settings: options.settings }),
          ...(options.jmxUser === undefined ? {} : { jmxUser: options.jmxUser }),
          ...(options.jmxPassword === undefined ? {} : { jmxPassword: options.jmxPassword }),
        });
  const findings: Finding[] = [];
  const include = new Set(options.include ?? ["gc", "compilation", "threads", "exceptions"]);

  if (include.has("gc") && summary.gc.count > 0) {
    const pausePercent =
      summary.durationMs === 0 ? 0 : (summary.gc.totalPauseMs / summary.durationMs) * 100;
    if (pausePercent > 20) {
      findings.push({ severity: "critical", code: "GC_PAUSE_PERCENT_HIGH", message: `JFR GC time share is ${pausePercent.toFixed(1)}%` });
    } else if (pausePercent > 10) {
      findings.push({ severity: "warning", code: "GC_FREQUENT", message: `JFR GC time share is ${pausePercent.toFixed(1)}%` });
    }
    if (summary.gc.maxPauseMs > 1000) {
      findings.push({ severity: "warning", code: "GC_PAUSE_LONG", message: `Max JFR GC pause is ${summary.gc.maxPauseMs.toFixed(1)}ms` });
    }
  }
  if (include.has("compilation") && summary.durationMs > 0) {
    const compilePercent = (summary.compilation.totalMs / summary.durationMs) * 100;
    if (compilePercent > 10) {
      findings.push({ severity: "info", code: "JIT_COMPILE_HOT", message: `JIT compilation share is ${compilePercent.toFixed(1)}%` });
    }
  }
  if (include.has("threads") && summary.threads.blockedEvents > 100) {
    findings.push({ severity: "warning", code: "THREAD_BLOCKED_HOT", message: `JFR recorded ${summary.threads.blockedEvents} blocked events` });
  }
  if (include.has("exceptions")) {
    const top = summary.exceptions[0];
    if (top !== undefined && top.count > 100) {
      findings.push({ severity: "warning", code: "EXCEPTION_HOT", message: `Frequent exceptions: ${top.type} x${top.count}` });
    }
  }

  return { summary, findings };
}
