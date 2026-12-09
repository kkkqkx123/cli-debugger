/**
 * .NET runtime provider
 */

import { DotnetProfiler } from "../profilers/dotnet.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** .NET provider backed by dotnet-trace / counters / dump */
export const dotnetRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "dotnet",
  async cpu(target, options, context) {
    return new DotnetProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).cpu(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
  },
  async memory(target, options, context) {
    return new DotnetProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).heap(target, {
      ...(options.top === undefined ? {} : { top: options.top }),
    });
  },
  async gc(target, options, context) {
    return new DotnetProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).gc(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
    });
  },
  async threads(target, _options, context) {
    return new DotnetProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).threads(target);
  },
};
