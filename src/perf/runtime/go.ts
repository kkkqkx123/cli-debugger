/**
 * Go runtime provider
 */

import { GoProfiler } from "../profilers/go.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** Go provider backed by net/http/pprof */
export const goRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "go",
  async cpu(target, options, context) {
    const fetched = await new GoProfiler({ config: context.config }).cpu(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
    return {
      tool: "go-pprof",
      durationMs: fetched.durationMs,
      sampleCount: fetched.hotSpots.length,
      foldedStacks: fetched.foldedStacks,
      hotSpots: fetched.hotSpots.map((entry) => ({
        symbol: entry.function,
        percentage: entry.flatPercent,
      })),
    };
  },
  async gc(target, _options, context) {
    const detected = await new GoProfiler({ config: context.config }).detect(target);
    if (!detected.enabled) {
      return null;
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
          code: "GC_METRICS_PARTIAL",
          message: "Go GC metrics need runtime/metrics scraping; endpoint is reachable",
        },
      ],
    };
  },
  async threads(target, _options, context) {
    return new GoProfiler({ config: context.config }).goroutine(target);
  },
};
