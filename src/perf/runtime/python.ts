/**
 * Python runtime provider
 */

import { PythonProfiler } from "../profilers/python.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** Python provider backed by py-spy */
export const pythonRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "python",
  async cpu(target, options, context) {
    const fetched = await new PythonProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).record(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
    return {
      tool: "py-spy",
      durationMs: fetched.durationMs,
      sampleCount: fetched.foldedStacks.length,
      foldedStacks: fetched.foldedStacks,
      hotSpots: fetched.hotSpots.map((entry) => ({
        symbol: entry.function,
        percentage: entry.percentage,
      })),
    };
  },
  async threads(target, options, context) {
    return new PythonProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).dump(target, {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
  },
};
