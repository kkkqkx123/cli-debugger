/**
 * Rust runtime provider
 */

import { NativeProfiler } from "../analysis/native/index.js";
import { RustProfiler } from "../profilers/rust.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** Rust provider backed by pprof-rs */
export const rustRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "rust",
  async cpu(target, options, context) {
    return new RustProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).cpu(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
  },
  async memory(target, options, context) {
    if (options.command !== undefined && options.command.length > 0) {
      return new RustProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).dhat(options.command, {
        ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      });
    }
    return new RustProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).heap(target, {
      ...(options.top === undefined ? {} : { top: options.top }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
  },
  async offCpu(target, options, context) {
    return new NativeProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).offCpu(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
  },
};
