/**
 * Perf dispatch handlers — Core capabilities
 */

import type { DispatchContext } from "../context.js";
import { requireOption, readRequiredText } from "../helpers.js";
import { PerfError, PerfErrorCode } from "../../errors.js";

export async function handleDoctor({
  analyzer,
  target,
}: DispatchContext): Promise<unknown> {
  {
    const { runDoctor } = await import("../../diagnostics/doctor.js");
    return runDoctor({
      ...(target === undefined ? {} : { target }),
      config: analyzer.config,
    });
  }
}

export async function handleDiagnose({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  {
    const { runDiagnose } = await import("../../diagnostics/diagnose.js");
    return runDiagnose(t, {
      ...(options.durationMs === undefined
        ? {}
        : { durationMs: options.durationMs }),
      config: analyzer.config,
    });
  }
}

export async function handleCpuProfile({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.cpuProfile(t, {
    durationMs: options.durationMs ?? 8000,
    ...(options.symbolize !== true ? {} : { symbolize: true as const }),
    ...(options.binary === undefined || options.binary.trim() === ""
      ? {}
      : { symbolBinary: options.binary.trim() }),
    ...(options.debuginfodUrl === undefined ||
    options.debuginfodUrl.trim() === ""
      ? {}
      : { debuginfodUrl: options.debuginfodUrl.trim() }),
  });
}

export async function handleCpuStat({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.cpu.stat(t, { durationMs: options.durationMs ?? 5000 });
}

export async function handleCpuOffcpu({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  {
    const durationMs = options.durationMs ?? 5000;
    const { resolveRuntimeProvider } = await import("../../runtime/index.js");
    const provider = resolveRuntimeProvider(t.runtime);
    if (provider?.offCpu !== undefined) {
      const provided = await provider.offCpu(
        t,
        { durationMs },
        {
          config: analyzer.config,
          ...(analyzer.commandRunner === undefined
            ? {}
            : { runner: analyzer.commandRunner }),
        },
      );
      if (provided !== null) {
        return provided;
      }
    }
    if (t.runtime === "jvm") {
      return analyzer.jvm.wall(t, { durationMs });
    }
    if (t.runtime === "go") {
      return analyzer.goTrace.fgprof(t, { durationMs });
    }
    return analyzer.native.offCpu(t, { durationMs });
  }
}

export async function handleCpuC2c({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.native.c2c(t, { durationMs: options.durationMs ?? 5000 });
}

export async function handleCpuAsync({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.jvm.asyncCpu(t, {
    event: options.event ?? "cpu",
    durationMs: options.durationMs ?? 5000,
  });
}

export async function handleMemHeap({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.heap.inspect(t);
}

export async function handleMemHisto({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.heap.histogram(t, {
    live: options.live,
    ...(options.top === undefined ? {} : { top: options.top }),
  });
}

export async function handleMemDump({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.heap.dump(
    t,
    options.file === undefined ? {} : { file: options.file },
  );
}

export async function handleMemDiff({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.heapDiff(t, {
    intervalMs: options.intervalMs ?? 10000,
    top: options.top ?? 20,
  });
}

export async function handleMemProfile({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.memoryProfile(t, {
    durationMs: options.durationMs ?? 10000,
    ...(options.command === undefined ? {} : { command: options.command }),
  });
}

export async function handleThreadDump({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  if (t.runtime === "native") {
    // Native targets have no JVM jstack; prefer eu-stack and fall back to
    // pstack/gstack (from gdb) when elfutils is not installed.
    try {
      return await analyzer.native.euStack(t);
    } catch (error) {
      try {
        return await analyzer.native.pstack(t);
      } catch {
        throw error;
      }
    }
  }
  return analyzer.threads.dump(t, { onlyDeadlocks: options.onlyDeadlocks });
}

export async function handleThreadHang({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.hang(t, {
    samples: options.samples ?? 3,
    intervalMs: options.intervalMs ?? 3000,
  });
}

export async function handleThreadLock({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  {
    const allowed = [
      "auto",
      "jstack",
      "async-profiler",
      "perf-lock",
      "helgrind",
      "drd",
    ] as const;
    const tool = allowed.includes(options.tool as never)
      ? (options.tool as (typeof allowed)[number])
      : "auto";
    return analyzer.compose.lock(t, {
      durationMs: options.durationMs ?? 5000,
      tool,
      ...(options.command === undefined ? {} : { command: options.command }),
    });
  }
}

export async function handleGcSample({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.gcAnalysis(t, {
    durationMs: options.durationMs ?? 10000,
    intervalMs: options.intervalMs ?? 1000,
    ...(options.log === undefined ? {} : { traceGcLog: options.log }),
  });
}

export async function handleGcJfr({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.jfrAnalysis(t, {
    durationMs: options.durationMs ?? 15000,
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    ...(options.jmxUser === undefined ? {} : { jmxUser: options.jmxUser }),
    ...(options.jmxPassword === undefined
      ? {}
      : { jmxPassword: options.jmxPassword }),
  });
}

export async function handleTraceRun({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.traceAnalysis(t, {
    durationMs: options.durationMs ?? 5000,
    ...(options.file === undefined ? {} : { file: options.file }),
  });
}

export async function handleIoProfile({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.ioProfile(t, {
    durationMs: options.durationMs ?? 5000,
    top: options.top ?? 20,
  });
}

export async function handleSyscallSummary({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.syscall.summary(t, {
    durationMs: options.durationMs ?? 5000,
  });
}

export async function handleSyscallLibrary({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.syscall.librarySummary(t, {
    durationMs: options.durationMs ?? 5000,
  });
}

export async function handleSystemSnapshot({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  {
    const [processSnapshot, systemSnapshot, cgroup] = await Promise.all([
      analyzer.system.snapshot(t),
      analyzer.system.system(),
      analyzer.system.cgroup(t),
    ]);
    return { process: processSnapshot, system: systemSnapshot, cgroup };
  }
}

export async function handleVmJinfo({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.jvm.jinfo(t);
}

export async function handleVmNmt({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.jvm.nativeMemory(t);
}

export async function handleVmJattach({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.jvm.jattach(t, { command: options.cmd ?? "threaddump" });
}

export async function handleCheckup({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.checkup(t, {
    cpuDurationMs: options.durationMs ?? 5000,
    ...(options.outputFile === undefined
      ? {}
      : { outputFile: options.outputFile }),
    format: options.checkupFormat ?? "json",
  });
}

export async function handleBaseline({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.baseline(t, {
    capture: options.capture ?? "full",
    ...(options.baselineFile === undefined
      ? {}
      : { baselineFile: options.baselineFile }),
    ...(options.outputFile === undefined
      ? {}
      : { outputFile: options.outputFile }),
  });
}

export async function handleBenchmarkCompare({
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const baselinePath = requireOption(
      capabilityName,
      "--baseline-file",
      options.baselineFile,
      "Pass a baseline BenchmarkResult JSON file.",
    );
    const currentPath = requireOption(
      capabilityName,
      "--file",
      options.file,
      "Pass a current BenchmarkResult JSON file.",
    );
    const [{ parseBenchmarkResult }, { compareBenchmarkResults }] =
      await Promise.all([
        import("../../parsers/common/benchmark.js"),
        import("../../compose/benchmark-compare.js"),
      ]);
    const [baselineText, currentText] = await Promise.all([
      readRequiredText(capabilityName, "--baseline-file", baselinePath),
      readRequiredText(capabilityName, "--file", currentPath),
    ]);
    return compareBenchmarkResults(
      parseBenchmarkResult(baselineText, { source: baselinePath }),
      parseBenchmarkResult(currentText, { source: currentPath }),
      { ...(options.top === undefined ? {} : { top: options.top }) },
    );
  }
}

export async function handleProfileDiff({
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const baselinePath = requireOption(
      capabilityName,
      "--baseline-file",
      options.baselineFile,
      "Pass a baseline CpuProfile JSON or folded-stacks file.",
    );
    const currentPath = requireOption(
      capabilityName,
      "--file",
      options.file,
      "Pass a current CpuProfile JSON or folded-stacks file.",
    );
    const [{ parseCpuProfileInput }, { cpuDiff }] = await Promise.all([
      import("../../parsers/common/profile-input.js"),
      import("../../compose/cpu-diff.js"),
    ]);
    const [baselineText, currentText] = await Promise.all([
      readRequiredText(capabilityName, "--baseline-file", baselinePath),
      readRequiredText(capabilityName, "--file", currentPath),
    ]);
    return cpuDiff(
      parseCpuProfileInput(baselineText, baselinePath),
      parseCpuProfileInput(currentText, currentPath),
      { ...(options.top === undefined ? {} : { top: options.top }) },
    );
  }
}

export async function handleSymbolize({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const foldedPath = requireOption(
      capabilityName,
      "--folded",
      options.folded,
      "Pass a folded-stacks file.",
    );
    const { parseCpuProfileInput } =
      await import("../../parsers/common/profile-input.js");
    const profile = parseCpuProfileInput(
      await readRequiredText(capabilityName, "--folded", foldedPath),
      foldedPath,
    );
    return analyzer.native.symbolizeProfile(profile, undefined, {
      ...(options.binary === undefined ? {} : { binary: options.binary }),
      ...(options.debuginfodUrl === undefined
        ? {}
        : { debuginfodUrl: options.debuginfodUrl }),
    });
  }
}

export async function handleFlameRender({
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const folded = requireOption(
      capabilityName,
      "--folded",
      options.folded,
      "Pass a folded-stacks file.",
    );
    const { readFile } = await import("node:fs/promises");
    const { renderFlamegraphSvg } = await import("../../output/visualize.js");
    const content = await readFile(folded, "utf8");
    return renderFlamegraphSvg(
      content,
      options.out === undefined ? {} : { outFile: options.out },
    );
  }
}

export async function handleSpeedscopeConvert({
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const folded = requireOption(
      capabilityName,
      "--folded",
      options.folded,
      "Pass a folded-stacks file.",
    );
    const { readFile } = await import("node:fs/promises");
    const { saveSpeedscope } = await import("../../output/visualize.js");
    const content = await readFile(folded, "utf8");
    return saveSpeedscope(
      content,
      options.out === undefined ? {} : { outFile: options.out },
    );
  }
}

export async function handlePushContinuous({
  options,
}: DispatchContext): Promise<unknown> {
  {
    const { readFile } = await import("node:fs/promises");
    const { pushFoldedStacks, pushPyroscope } =
      await import("../../observe/continuous.js");
    if (options.folded !== undefined) {
      const content = await readFile(options.folded, "utf8");
      if (options.url !== undefined) {
        return pushFoldedStacks(content, {
          url: options.url,
          name: options.app ?? "cpu",
        });
      }
      if (options.server !== undefined) {
        return pushPyroscope(content, {
          serverAddress: options.server,
          appName: options.app ?? "cpu",
        });
      }
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "Capability 'push.continuous' with folded input requires a url or server",
        ["Provide url for folded text or server for Pyroscope / Alloy."],
      );
    }
    if (options.pprof !== undefined) {
      if (options.server === undefined) {
        throw new PerfError(
          PerfErrorCode.InvalidInput,
          "Capability 'push.continuous' with pprof input requires a server",
          ["Provide server for Pyroscope / Alloy."],
        );
      }
      return pushPyroscope(
        { pprofFile: options.pprof },
        {
          serverAddress: options.server,
          appName: options.app ?? "cpu",
        },
      );
    }
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Capability 'push.continuous' requires folded or pprof input",
      ["Provide an input file with folded or pprof."],
    );
  }
}
