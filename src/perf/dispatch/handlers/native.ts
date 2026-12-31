/**
 * Perf dispatch handlers — Native capabilities
 */

import type { DispatchContext } from "../context.js";
import { requireCommand, requireOption } from "../helpers.js";

export async function handleNativeGprof({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const file = requireOption(
      capabilityName,
      "--file",
      options.file,
      "Pass a gmon.out file or an existing gprof text report.",
    );
    return analyzer.native.gprof({
      file,
      ...(options.binary === undefined ? {} : { binary: options.binary }),
    });
  }
}

export async function handleNativePerfMem({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.native.perfMem(t, { durationMs: options.durationMs ?? 5000 });
}

export async function handleNativePerfSched({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.native.perfSched(t, {
    durationMs: options.durationMs ?? 5000,
  });
}

export async function handleNativeEuStack({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.native.euStack(t);
}

export async function handleNativePstack({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.native.pstack(t);
}

export async function handleNativeBpftrace({
  analyzer,
  t,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const script = requireOption(
      capabilityName,
      "--script",
      options.script,
      "Pass a bpftrace one-liner program.",
    );
    return analyzer.native.bpftrace(t, { script });
  }
}

export async function handleNativeBcc({
  analyzer,
  t,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const tool = requireOption(
      capabilityName,
      "--tool",
      options.tool,
      "Pass a BCC tool name, e.g. opensnoop.",
    );
    return analyzer.native.bccTool(t, {
      tool,
      ...(options.args === undefined ? {} : { args: options.args }),
    });
  }
}

export async function handleNativeMemcheck({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.memory.memcheck(command);
  }
}

export async function handleNativeCallgrind({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.native.callgrind(command);
  }
}

export async function handleNativeMassif({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.memory.massif(command);
  }
}

export async function handleNativeDrd({
  analyzer,
  t,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.compose.lock(t, {
      durationMs: options.durationMs ?? 5000,
      tool: "drd",
      command,
    });
  }
}

export async function handleNativeGperftools({
  analyzer,
  t,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const file = requireOption(
      capabilityName,
      "--file",
      options.file,
      "Pass an existing tcmalloc .heap profile.",
    );
    return analyzer.memory.gperftoolsHeap(t, {
      profileFile: file,
      ...(options.top === undefined ? {} : { top: options.top }),
    });
  }
}

export async function handleNativeCachegrind({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.native.cachegrind(command);
  }
}

export async function handleNativeHelgrind({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.native.helgrind(command);
  }
}

export async function handleNativeSymbols({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.native.symbolQuality(t);
}

export async function handleNativeGdbstack({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.native.gdbStack(t);
}

export async function handleNativeHeaptrack({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.memory.heaptrack(command);
  }
}

export async function handleNativeDhat({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const command = requireCommand(capabilityName, options);
    return analyzer.rust.dhat(command);
  }
}

export async function handleNativePerfTop({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.cpu.snapshotTop(t, {
    durationMs: options.durationMs ?? 5000,
    ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
  });
}

export async function handleNativeAnnotate({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const file = requireOption(
      capabilityName,
      "--file",
      options.file,
      "Pass a perf.data file recorded with `perf record -g`.",
    );
    return analyzer.native.annotate({
      dataFile: file,
      ...(options.symbol === undefined ? {} : { symbol: options.symbol }),
    });
  }
}

export async function handleNativePerfScript({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const file = requireOption(
      capabilityName,
      "--file",
      options.file,
      "Pass a perf.data file recorded with `perf record -g`.",
    );
    return analyzer.native.perfScript({
      dataFile: file,
      mode: options.scriptFormat ?? "folded",
    });
  }
}

export async function handleNativePerfTrace({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.native.perfTrace(t, {
    durationMs: options.durationMs ?? 5000,
  });
}

export async function handleNativeFtrace({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  const tracer = options.tracer === "function" ? "function" : "function_graph";
  return analyzer.native.ftrace(t, {
    tracer,
    durationMs: options.durationMs ?? 5000,
  });
}
