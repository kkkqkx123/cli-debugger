/**
 * Go runtime provider
 */

import { GoProfiler } from "../profilers/go.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** Go provider backed by net/http/pprof */
export const goRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "go",
  async cpu(target, options, context) {
    const fetched = await new GoProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).cpu(target, {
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
    const detected = await new GoProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).detect(target);
    if (!detected.enabled) {
      return null;
    }
    throw new PerfError(
      PerfErrorCode.NotImplemented,
      "Go GC metrics need runtime/metrics scraping",
      [
        "Scrape the pprof endpoint with runtime/metrics for GC counts and pauses.",
        "Use traceAnalysis for scheduler and GC pause triage instead.",
      ],
    );
  },
  async threads(target, _options, context) {
    return new GoProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).goroutine(target);
  },
};
