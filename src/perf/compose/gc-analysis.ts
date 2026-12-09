/**
 * gcAnalysis composition — cross-runtime GC profile
 *
 * JVM uses jstat sampling, Node parses --trace-gc logs, Go reads
 * runtime/metrics over HTTP. All paths converge on GcAnalysisResult.
 */

import type { PerfComposeDeps } from "./deps.js";
import type { Finding, GcAnalysisResult, PerfTarget } from "../types/index.js";
import { resolveRuntimeProvider } from "../runtime/index.js";

/** Options for gcAnalysis */
export interface GcAnalysisComposeOptions {
  durationMs?: number;
  intervalMs?: number;
  traceGcLog?: string;
}

/** Cross-runtime GC analysis with unified pause statistics */
export async function gcAnalysis(
  target: PerfTarget,
  options: GcAnalysisComposeOptions = {},
  deps: PerfComposeDeps = {},
): Promise<GcAnalysisResult> {
  const config = deps.config ?? {};
  const runner = deps.runner;
  const findings: Finding[] = [];

  if (target.remote === true && target.jmxEndpoint !== undefined) {
    const { isJstatdEndpoint, parseJstatdEndpoint } = await import("../runners/remote.js");
    const { GcMonitor } = await import("../analysis/gc.js");
    if (isJstatdEndpoint(target.jmxEndpoint)) {
      const endpoint = parseJstatdEndpoint(target.jmxEndpoint);
      const stats = await new GcMonitor({ config, ...(runner === undefined ? {} : { runner }) }).sampleRemote(
        { host: endpoint.host, port: endpoint.port, vmid: endpoint.vmid },
        { intervalMs: options.intervalMs ?? 1000, durationMs: options.durationMs ?? 10000 },
      );
      return toResult(target.runtime, stats, options.durationMs ?? 10000, findings);
    }
    const { PerfError, PerfErrorCode } = await import("../errors.js");
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "JMX service URLs do not expose GC counters; pass a jstatd endpoint instead",
      [
        "Use jstatd://host[:port]/vmid or <vmid>@host[:port] for remote GC sampling.",
        "Use service:jmx:rmi:///jndi/rmi://host:port/jmxrmi with jfrAnalysis for JFR events.",
        "Or run the analysis through the daemon on the target host.",
      ],
    );
  }

  const provider = resolveRuntimeProvider(target.runtime);
  if (provider?.gc !== undefined) {
    const provided = await provider.gc(
      target,
      {
        ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
        ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
        ...(options.traceGcLog === undefined ? {} : { traceGcLog: options.traceGcLog }),
      },
      { config, ...(runner === undefined ? {} : { runner }) },
    );
    if (provided !== null) {
      return provided;
    }
  }

  if (target.runtime === "jvm") {
    const { GcMonitor } = await import("../analysis/gc.js");
    const stats = await new GcMonitor({ config, ...(runner === undefined ? {} : { runner }) }).sample(target, {
      intervalMs: options.intervalMs ?? 1000,
      durationMs: options.durationMs ?? 10000,
    });
    return toResult(target.runtime, stats, options.durationMs ?? 10000, findings);
  }

  if (target.runtime === "js") {
    if (options.traceGcLog === undefined) {
      throw new (await import("../errors.js")).PerfError(
        (await import("../errors.js")).PerfErrorCode.InvalidInput,
        "Node GC analysis requires a --trace-gc log file",
        ["Run node with --trace-gc and pass traceGcLog explicitly."],
      );
    }
    const { NodeProfiler } = await import("../profilers/node.js");
    const events = await new NodeProfiler({ config }).parseGcLog(options.traceGcLog);
    const totalPauseMs = events.reduce((sum, event) => sum + event.pauseMs, 0);
    const maxPauseMs = events.reduce((max, event) => Math.max(max, event.pauseMs), 0);
    const durationMs = options.durationMs ?? 10000;
    const pausePercent = durationMs === 0 ? 0 : (totalPauseMs / durationMs) * 100;
    if (maxPauseMs > 1000) {
      findings.push({ severity: "warning", code: "GC_PAUSE_LONG", message: `Max GC pause is ${maxPauseMs.toFixed(1)}ms` });
    }
    return {
      runtime: target.runtime,
      totalGcCount: events.length,
      totalPauseMs,
      avgPauseMs: events.length === 0 ? 0 : totalPauseMs / events.length,
      maxPauseMs,
      pausePercent,
      findings,
    };
  }

  if (target.runtime === "go") {
    const { GoProfiler } = await import("../profilers/go.js");
    const detected = await new GoProfiler({ config, ...(runner === undefined ? {} : { runner }) }).detect(target);
    if (!detected.enabled) {
      throw new (await import("../errors.js")).PerfError(
        (await import("../errors.js")).PerfErrorCode.InvalidTarget,
        "Go GC analysis requires an enabled pprof endpoint",
        ["Enable net/http/pprof in the target program."],
      );
    }
    throw new (await import("../errors.js")).PerfError(
      (await import("../errors.js")).PerfErrorCode.NotImplemented,
      "Go GC metrics need runtime/metrics scraping",
      [
        "Scrape the pprof endpoint with runtime/metrics for GC counts and pauses.",
        "Use traceAnalysis for scheduler and GC pause triage instead.",
      ],
    );
  }

  return {
    runtime: target.runtime,
    totalGcCount: 0,
    totalPauseMs: 0,
    avgPauseMs: 0,
    maxPauseMs: 0,
    pausePercent: 0,
    findings: [
      {
        severity: "info",
        code: "GC_NOT_APPLICABLE",
        message: `GC analysis does not apply to runtime ${target.runtime}`,
      },
    ],
  };
}

/** Shared pause statistics for local and jstatd GC samples */
function toResult(
  runtime: PerfTarget["runtime"],
  stats: import("../types/index.js").GcStats,
  durationMs: number,
  findings: Finding[],
): GcAnalysisResult {
  const totalPauseMs = stats.totalGcTimeMs;
  const pausePercent = durationMs === 0 ? 0 : (totalPauseMs / durationMs) * 100;
  if (pausePercent > 20) {
    findings.push({ severity: "critical", code: "GC_PAUSE_PERCENT_HIGH", message: `GC time share is ${pausePercent.toFixed(1)}%` });
  } else if (pausePercent > 10) {
    findings.push({ severity: "warning", code: "GC_FREQUENT", message: `GC time share is ${pausePercent.toFixed(1)}%` });
  }
  return {
    runtime,
    totalGcCount: stats.totalGcCount,
    totalPauseMs,
    avgPauseMs: stats.totalGcCount === 0 ? 0 : totalPauseMs / stats.totalGcCount,
    maxPauseMs: stats.avgMajorGcMs,
    pausePercent,
    findings,
  };
}
