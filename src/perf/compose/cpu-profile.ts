/**
 * cpuProfile composition — runtime-dispatched CPUprofile
 *
 * Selects the sampler by PerfTarget.runtime: async-profiler for JVM,
 * pprof for Go, py-spy for Python, CDP for Node and perf otherwise.
 * The optional symbolization pipeline is a post-processing stage over
 * the sampled folded stacks. It is off by default and never changes
 * sampling counts or hotspot ordering.
 */

import type { PerfConfig } from "../../types/config.js";
import type { CpuProfile, CpuProfileResult, PerfTarget } from "../types/index.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { resolveRuntimeProvider } from "../runtime/index.js";

/** Options for cpuProfile */
export interface CpuProfileComposeOptions {
  durationMs?: number;
  frequency?: number;
  outputDir?: string;
  outputFile?: string;
  /** Enable the one-shot native symbolization pipeline (default false) */
  symbolize?: boolean;
  /** Explicit unstripped binary for symbolization (overrides process mapping) */
  symbolBinary?: string;
  /** debuginfod server URL for system-library symbols */
  debuginfodUrl?: string;
  /** Independent timeout for symbolizer invocations */
  symbolTimeout?: number;
}

/** Dependencies for cpuProfile */
export interface CpuProfileComposeDeps {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** CPUprofile across runtimes with a unified CpuProfile result */
export async function cpuProfile(
  target: PerfTarget,
  options: CpuProfileComposeOptions = {},
  deps: CpuProfileComposeDeps = {},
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
      { config, ...(deps.runner === undefined ? {} : { runner: deps.runner }) },
    );
    if (provided !== null) {
      profile = provided;
      const hotSpots = [...profile.hotSpots]
        .sort((a, b) => b.percentage - a.percentage)
        .slice(0, 10)
        .map((entry) => ({ symbol: entry.symbol, percentage: entry.percentage }));
      const base: CpuProfileResult = {
        profile,
        hotSpots,
        ...(options.outputFile === undefined ? {} : { reportFile: options.outputFile }),
      };
      if (options.symbolize !== true) {
        return base;
      }
      return withSymbolization(target, base, options, deps);
    }
  }

  if (target.runtime === "jvm") {
    const { JvmProfiler } = await import("../profilers/jvm.js");
    profile = await new JvmProfiler({
      config,
      ...(deps.runner === undefined ? {} : { runner: deps.runner }),
    }).asyncCpu(target, { durationMs });
  } else if (target.runtime === "go") {
    const { GoProfiler } = await import("../profilers/go.js");
    const go = new GoProfiler({
      config,
      ...(deps.runner === undefined ? {} : { runner: deps.runner }),
    });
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
    const { PythonProfiler } = await import("../profilers/python.js");
    const fetched = await new PythonProfiler({
      config,
      ...(deps.runner === undefined ? {} : { runner: deps.runner }),
    }).record(target, { durationMs });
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
    const { NodeProfiler } = await import("../profilers/node.js");
    profile = await new NodeProfiler({ config }).cdpCpuProfile(target, { durationMs });
  } else {
    const { CpuProfiler } = await import("../analysis/cpu.js");
    profile = await new CpuProfiler({
      config,
      ...(deps.runner === undefined ? {} : { runner: deps.runner }),
    }).profile(target, {
      durationMs,
      frequency: options.frequency ?? 99,
      outputDir: options.outputDir ?? config.outputDir ?? ".",
    });
  }

  const hotSpots = [...profile.hotSpots]
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 10)
    .map((entry) => ({ symbol: entry.symbol, percentage: entry.percentage }));

  const base: CpuProfileResult = {
    profile,
    hotSpots,
    ...(options.outputFile === undefined ? {} : { reportFile: options.outputFile }),
  };
  if (options.symbolize !== true) {
    return base;
  }
  return withSymbolization(target, base, options, deps);
}

/**
 * Run the symbolization pipeline over an already sampled profile.
 * Failures degrade to a summary with suggestions; the sampled profile
 * is always preserved.
 */
async function withSymbolization(
  target: PerfTarget,
  base: CpuProfileResult,
  options: CpuProfileComposeOptions,
  deps: CpuProfileComposeDeps,
): Promise<CpuProfileResult> {
  const config = deps.config ?? {};
  try {
    const { NativeProfiler } = await import("../analysis/native/index.js");
    const profiler = new NativeProfiler({
      config,
      ...(deps.runner === undefined ? {} : { runner: deps.runner }),
    });
    const { profile: symbolized, symbolization } = await profiler.symbolizeProfile(
      base.profile,
      target,
      {
        ...(options.symbolBinary === undefined ? {} : { binary: options.symbolBinary }),
        ...(options.debuginfodUrl === undefined && config.debuginfodUrl === undefined
          ? {}
          : {
              debuginfodUrl:
                options.debuginfodUrl ?? (config.debuginfodUrl as string | undefined),
            }),
        ...(options.symbolTimeout === undefined ? {} : { timeout: options.symbolTimeout }),
        ...(deps.runner === undefined ? {} : { runner: deps.runner }),
      },
    );
    const hotSpots = [...symbolized.hotSpots]
      .sort((a, b) => b.percentage - a.percentage)
      .slice(0, 10)
      .map((entry) => ({ symbol: entry.symbol, percentage: entry.percentage }));
    return { ...base, profile: symbolized, hotSpots, symbolization };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      symbolization: {
        enabled: true,
        unknownBefore: 0,
        unknownAfter: 0,
        improvement: 0,
        resolvedCount: 0,
        unresolvedCount: 0,
        totalAddresses: 0,
        sourcesUsed: [],
        missingBinaries: [],
        suggestions: [
          "Symbolization failed before any address was resolved; the sampled profile is unchanged.",
          "Rebuild with -g or configure debuginfod for system-library frames.",
        ],
        degradations: [reason],
        jitFrames: 0,
      },
    };
  }
}
