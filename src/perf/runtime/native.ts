/**
 * Native runtime provider
 */

import { CpuProfiler } from "../api/cpu.js";
import { MemoryAnalyzer } from "../api/memory.js";
import { NativeProfiler } from "../api/native.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** Native provider backed by perf and valgrind */
export const nativeRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "native",
  async cpu(target, options, context) {
    return new CpuProfiler({ config: context.config }).profile(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
      ...(options.frequency === undefined ? {} : { frequency: options.frequency }),
    });
  },
  async memory(_target, options, context) {
    if (options.command === undefined || options.command.length === 0) {
      return null;
    }
    return new MemoryAnalyzer({ config: context.config }).massif(options.command, {
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
  },
  async offCpu(target, options, context) {
    return new NativeProfiler({ config: context.config }).offCpu(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
  },
};
