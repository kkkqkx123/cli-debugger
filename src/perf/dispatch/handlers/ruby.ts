/**
 * Perf dispatch handlers — Ruby capabilities
 */

import type { DispatchContext } from "../context.js";
import { requireCommand } from "../helpers.js";

export async function handleRubyCpu({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.ruby.cpu(t, { durationMs: options.durationMs ?? 8000 });
}

export async function handleRubyDump({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.ruby.dump(t);
}

export async function handleRubyMemory({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.ruby.memory(command);
  }
}

export async function handleRubyInstrument({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.ruby.instrument(command, {
      tool:
        options.tool === "ruby-prof" || options.tool === "memory_profiler"
          ? options.tool
          : "stackprof",
      mode: options.mode ?? "cpu",
      ...(options.out === undefined ? {} : { outputFile: options.out }),
    });
  }
}

export async function handleRubyCallgrind({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.ruby.callgrind(command, {
      ...(options.out === undefined ? {} : { outputFile: options.out }),
    });
  }
}
