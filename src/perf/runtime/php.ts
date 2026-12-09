/**
 * PHP runtime provider
 */

import { PhpProfiler } from "../profilers/php.js";
import type { RuntimeProfilerProvider } from "./provider.js";

/** PHP provider backed by phpspy / Xdebug */
export const phpRuntimeProvider: RuntimeProfilerProvider = {
  runtime: "php",
  async cpu(target, options, context) {
    return new PhpProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).cpu(target, {
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
      ...(options.command === undefined ? {} : { command: options.command }),
    });
  },
  async memory(_target, options, context) {
    if (options.command === undefined || options.command.length === 0) {
      return null;
    }
    return new PhpProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).memory(options.command);
  },
  async threads(target, _options, context) {
    return new PhpProfiler({ config: context.config, ...(context.runner === undefined ? {} : { runner: context.runner }) }).dump(target);
  },
};
