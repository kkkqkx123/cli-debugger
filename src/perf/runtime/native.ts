/**
 * Native runtime provider
 */

import { CpuProfiler } from "../analysis/cpu.js";
import { MemoryAnalyzer } from "../analysis/memory.js";
import { NativeProfiler } from "../analysis/native/index.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** Native provider backed by perf and valgrind */
export const nativeRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "native",
  async cpu(target, options, context) {
    return new CpuProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).profile(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
      ...(options.frequency === undefined ? {} : { frequency: options.frequency }),
    });
  },
  async memory(_target, options, context) {
    if (options.command === undefined || options.command.length === 0) {
      return null;
    }
    return new MemoryAnalyzer({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).massif(options.command, {
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
  },
  async offCpu(target, options, context) {
    return new NativeProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).offCpu(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
  },
};
