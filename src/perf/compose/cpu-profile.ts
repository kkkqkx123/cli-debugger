/**
 * cpuProfile composition — runtime-dispatched CPUprofile
 *
 * Selects the sampler by PerfTarget.runtime: async-profiler for JVM,
 * pprof for Go, py-spy for Python, CDP for Node and perf otherwise.
 */

import type { PerfConfig } from "../../types/config.js";
import type { CpuProfile, CpuProfileResult, PerfTarget } from "../types.js";
import { resolveRuntimeProvider } from "../runtime/index.js";

/** Options for cpuProfile */
export interface CpuProfileComposeOptions {
  durationMs?: number;
  frequency?: number;
  outputDir?: string;
  outputFile?: string;
}

/** CPUprofile across runtimes with a unified CpuProfile result */
export async function cpuProfile(
  target: PerfTarget,
  options: CpuProfileComposeOptions = {},
  deps: { config?: Partial<PerfConfig> } = {},
): Promise<CpuProfileResult> {
  const config = deps.config ?? {};
  const durationMs = options.durationMs ?? 8000;
  let profile: CpuProfile;

  const provider = resolveRuntimeProvider(target.runtime);
  if (provider?.cpu !== undefined) {
    const provided = await provider.cpu(
      target,
      {
        durationMs,
        ...(options.frequency === undefined ? {} : { frequency: options.frequency }),
        ...(options.outputDir === undefined ? {} : { outputDir: options.outputDir }),
        ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      },
      { config },
    );
    if (provided !== null) {
      profile = provided;
      const hotSpots = [...profile.hotSpots]
        .sort((a, b) => b.percentage - a.percentage)
        .slice(0, 10)
        .map((entry) => ({ symbol: entry.symbol, percentage: entry.percentage }));
      return {
        profile,
        hotSpots,
        ...(options.outputFile === undefined ? {} : { reportFile: options.outputFile }),
      };
    }
  }

  if (target.runtime === "jvm") {
    const { JvmProfiler } = await import("../api/jvm.js");
    profile = await new JvmProfiler({ config }).asyncCpu(target, { durationMs });
  } else if (target.runtime === "go") {
    const { GoProfiler } = await import("../api/go.js");
    const go = new GoProfiler({ config });
    const fetched = await go.cpu(target, { durationMs });
    profile = {
      tool: "go-pprof",
      durationMs: fetched.durationMs,
      sampleCount: fetched.hotSpots.length,
      foldedStacks: fetched.foldedStacks,
      hotSpots: fetched.hotSpots.map((entry) => ({
        symbol: entry.function,
        percentage: entry.flatPercent,
      })),
    };
  } else if (target.runtime === "python") {
    const { PythonProfiler } = await import("../api/python.js");
    const fetched = await new PythonProfiler({ config }).record(target, { durationMs });
    profile = {
      tool: "py-spy",
      durationMs: fetched.durationMs,
      sampleCount: fetched.foldedStacks.length,
      foldedStacks: fetched.foldedStacks,
      hotSpots: fetched.hotSpots.map((entry) => ({
        symbol: entry.function,
        percentage: entry.percentage,
      })),
    };
  } else if (target.runtime === "js") {
    const { NodeProfiler } = await import("../api/node.js");
    profile = await new NodeProfiler({ config }).cdpCpuProfile(target, { durationMs });
  } else {
    const { CpuProfiler } = await import("../api/cpu.js");
    profile = await new CpuProfiler({ config }).profile(target, {
      durationMs,
      frequency: options.frequency ?? 99,
      outputDir: options.outputDir ?? config.outputDir ?? ".",
    });
  }

  const hotSpots = [...profile.hotSpots]
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 10)
    .map((entry) => ({ symbol: entry.symbol, percentage: entry.percentage }));

  return {
    profile,
    hotSpots,
    ...(options.outputFile === undefined ? {} : { reportFile: options.outputFile }),
  };
}
