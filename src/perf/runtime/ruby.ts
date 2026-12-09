/**
 * Ruby runtime provider
 */

import { RubyProfiler } from "../profilers/ruby.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** Ruby provider backed by rbspy */
export const rubyRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "ruby",
  async cpu(target, options, context) {
    return new RubyProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).cpu(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
      ...(options.command === undefined ? {} : { command: options.command }),
    });
  },
  async memory(_target, options, context) {
    if (options.command === undefined || options.command.length === 0) {
      return null;
    }
    return new RubyProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).memory(options.command);
  },
  async threads(target, _options, context) {
    return new RubyProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).dump(target);
  },
};
