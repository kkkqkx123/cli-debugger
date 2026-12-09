/**
 * Node.js runtime provider
 */

import { NodeProfiler } from "../profilers/node.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** Node provider backed by CDP */
export const nodeRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "js",
  async cpu(target, options, context) {
    return new NodeProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).cdpCpuProfile(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
  },
  async gc(target, options, context) {
    if (options.traceGcLog === undefined) {
      return null;
    }
    const events = await new NodeProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).parseGcLog(
      options.traceGcLog,
    );
    const totalPauseMs = events.reduce((sum, event) => sum + event.pauseMs, 0);
    const maxPauseMs = events.reduce((max, event) => Math.max(max, event.pauseMs), 0);
    const durationMs = options.durationMs ?? 10000;
    return {
      runtime: target.runtime,
      totalGcCount: events.length,
      totalPauseMs,
      avgPauseMs: events.length === 0 ? 0 : totalPauseMs / events.length,
      maxPauseMs,
      pausePercent: durationMs === 0 ? 0 : (totalPauseMs / durationMs) * 100,
      findings: [],
    };
  },
};
