/**
 * JVM runtime provider
 */

import { GcMonitor } from "../analysis/gc.js";
import { JvmProfiler } from "../profilers/jvm.js";
import { ThreadDumper } from "../analysis/threads.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** JVM provider backed by async-profiler and jstat */
export const jvmRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "jvm",
  async cpu(target, options, context) {
    return new JvmProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).asyncCpu(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
  },
  async memory(target, options, context) {
    return new JvmProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).alloc(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
  },
  async gc(target, options, context) {
    const durationMs = options.durationMs ?? 10000;
    const stats = await new GcMonitor({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).sample(target, {
      ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
      durationMs,
    });
    const totalPauseMs = stats.totalGcTimeMs;
    return {
      runtime: target.runtime,
      totalGcCount: stats.totalGcCount,
      totalPauseMs,
      avgPauseMs: stats.totalGcCount === 0 ? 0 : totalPauseMs / stats.totalGcCount,
      maxPauseMs: stats.avgMajorGcMs,
      pausePercent: durationMs === 0 ? 0 : (totalPauseMs / durationMs) * 100,
      findings: [],
    };
  },
  async threads(target, options, context) {
    return new ThreadDumper({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).dump(target, {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
  },
  async offCpu(target, options, context) {
    return new JvmProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).wall(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
  },
};
