/**
 * Checkup collectors
 *
 * Runtime-dispatched section collection with degradation recording.
 */

import type { PerfConfig } from "../../../types/config.js";
import type { CheckupReport, Degradation, PerfTarget } from "../../types/index.js";
import type { RuntimeProfilerProvider } from "../../runtime/provider.js";
import type { ExternalCommandRunner } from "../../runners/runner.js";
import type { CheckupOptions } from "./context.js";
import { degradation } from "./context.js";

export async function collectFromProvider(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
  provider: RuntimeProfilerProvider,
  runner?: ExternalCommandRunner,
): Promise<void> {
  const context = { config, ...(runner === undefined ? {} : { runner }) };
  if (provider.cpu === undefined) {
    if (options.includeCpuProfile !== false) {
      degradations.push(
        degradation("cpu", `CPU profiling is not supported for ${target.runtime}`),
      );
    }
  } else if (options.includeCpuProfile !== false) {
    try {
      const profile = await provider.cpu(
        target,
        { durationMs: options.cpuDurationMs ?? 5000 },
        context,
      );
      if (profile !== null) {
        report.sections.cpu = profile;
      } else {
        degradations.push(
          degradation("cpu", `CPU profiling is unavailable for ${target.runtime}`),
        );
      }
    } catch (error) {
      degradations.push(
        degradation(
          "cpu",
          error instanceof Error ? error.message : "CPU profile failed",
          `Enable the ${target.runtime} profiler or pass an explicit endpoint.`,
        ),
      );
    }
  }
  if (provider.memory === undefined) {
    degradations.push(
      degradation("memory", `Memory profiling is not supported for ${target.runtime}`),
    );
  } else {
    try {
      const memory = await provider.memory(target, { top: 20 }, context);
      if (memory !== null) {
        report.sections.memory = memory;
      } else {
        degradations.push(
          degradation(
            "memory",
            `Memory profiling for ${target.runtime} requires a wrapped launch command`,
            "Pass --command to profile a launched program.",
          ),
        );
      }
    } catch (error) {
      degradations.push(
        degradation(
          "memory",
          error instanceof Error ? error.message : "Memory profile failed",
          `Install the ${target.runtime} heap tooling or wrap the program launch.`,
        ),
      );
    }
  }
  if (provider.gc !== undefined) {
    try {
      const gc = await provider.gc(
        target,
        {
          durationMs: options.gcDurationMs ?? 5000,
          intervalMs: options.gcIntervalMs ?? 1000,
        },
        context,
      );
      if (gc !== null) {
        report.sections.gc = gc;
      }
    } catch (error) {
      degradations.push(
        degradation("gc", error instanceof Error ? error.message : "GC analysis failed"),
      );
    }
  } else {
    degradations.push(
      degradation(
        "gc",
        `GC analysis does not apply to runtime ${target.runtime}`,
      ),
    );
  }
  if (provider.threads === undefined) {
    degradations.push(
      degradation("threads", `Thread dumps are not supported for ${target.runtime}`),
    );
  } else {
    try {
      const threads = await provider.threads(target, {}, context);
      if (threads !== null) {
        report.sections.threads = threads;
      } else {
        degradations.push(
          degradation("threads", `Thread dumps are unavailable for ${target.runtime}`),
        );
      }
    } catch (error) {
      degradations.push(
        degradation(
          "threads",
          error instanceof Error ? error.message : "Thread dump failed",
          `Verify ptrace permissions for the ${target.runtime} sampler.`,
        ),
      );
    }
  }
}

export async function collectJvm(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
  runner?: ExternalCommandRunner,
): Promise<void> {
  const { HeapAnalyzer } = await import("../../analysis/heap.js");
  const { ThreadDumper } = await import("../../analysis/threads.js");
  const { GcMonitor } = await import("../../analysis/gc.js");
  const heap = new HeapAnalyzer({ config, ...(runner === undefined ? {} : { runner }) });
  const threads = new ThreadDumper({ config, ...(runner === undefined ? {} : { runner }) });
  const gc = new GcMonitor({ config, ...(runner === undefined ? {} : { runner }) });
  try {
    report.sections.memory = (await heap.inspect(target)).histogram as unknown as CheckupReport["sections"]["memory"];
  } catch (error) {
    degradations.push(
      degradation(
        "memory",
        error instanceof Error ? error.message : "Heap inspection failed",
        "Use a JDK matching the target JVM.",
      ),
    );
  }
  try {
    report.sections.threads = (await threads.dump(target)) as unknown as CheckupReport["sections"]["threads"];
  } catch (error) {
    degradations.push(
      degradation(
        "threads",
        error instanceof Error ? error.message : "Thread dump failed",
        "Verify jstack can attach to the target.",
      ),
    );
  }
  try {
    if (target.remote === true && target.jmxEndpoint !== undefined) {
      const { isJstatdEndpoint, parseJstatdEndpoint } = await import("../../runners/remote.js");
      if (isJstatdEndpoint(target.jmxEndpoint)) {
        const endpoint = parseJstatdEndpoint(target.jmxEndpoint);
        const remoteStats = await gc.sampleRemote(
          { host: endpoint.host, port: endpoint.port, vmid: endpoint.vmid },
          {
            intervalMs: options.gcIntervalMs ?? 1000,
            durationMs: options.gcDurationMs ?? 5000,
          },
        );
        report.sections.gc = remoteStats;
      } else {
        throw new Error("Remote JMX targets need a jstatd endpoint for GC sampling");
      }
    } else {
      report.sections.gc = await gc.sample(target, {
        intervalMs: options.gcIntervalMs ?? 1000,
        durationMs: options.gcDurationMs ?? 5000,
      });
    }
  } catch (error) {
    degradations.push(
      degradation(
        "gc",
        error instanceof Error ? error.message : "GC sampling failed",
        "Verify jstat can attach to the target.",
      ),
    );
  }
  if (options.includeCpuProfile !== false) {
    await collectCpu(report, degradations, target, options, config, runner);
  }
}

export async function collectGo(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
  runner?: ExternalCommandRunner,
): Promise<void> {
  const { GoProfiler } = await import("../../profilers/go.js");
  const go = new GoProfiler({ config, ...(runner === undefined ? {} : { runner }) });
  try {
    const detected = await go.detect(target);
    if (!detected.enabled) {
      degradations.push(
        degradation(
          "pprof",
          `pprof endpoint is not reachable at ${detected.endpoint}`,
          "Enable net/http/pprof in the target program.",
        ),
      );
      return;
    }
  } catch (error) {
    degradations.push(
      degradation(
        "pprof",
        error instanceof Error ? error.message : "pprof probe failed",
        "Enable net/http/pprof in the target program.",
      ),
    );
    return;
  }
  try {
    report.sections.memory = (await go.heap(target)) as unknown as CheckupReport["sections"]["memory"];
  } catch (error) {
    degradations.push(
      degradation("memory", error instanceof Error ? error.message : "Go heap fetch failed"),
    );
  }
  try {
    report.sections.threads = (await go.goroutine(target)) as unknown as CheckupReport["sections"]["threads"];
  } catch (error) {
    degradations.push(
      degradation("threads", error instanceof Error ? error.message : "Goroutine dump failed"),
    );
  }
  try {
    report.sections.cpu = await goCpuAsProfile(go, target, options);
  } catch (error) {
    degradations.push(
      degradation("cpu", error instanceof Error ? error.message : "Go CPU profile failed"),
    );
  }
}

export async function goCpuAsProfile(
  go: { cpu: (target: PerfTarget, options?: { durationMs?: number }) => Promise<{ foldedStacks: string[]; durationMs: number; hotSpots: Array<{ function: string; flatPercent: number }> }> },
  target: PerfTarget,
  options: CheckupOptions,
): Promise<CheckupReport["sections"]["cpu"]> {
  const profile = await go.cpu(target, { durationMs: options.cpuDurationMs ?? 5000 });
  return {
    tool: "go-pprof",
    durationMs: profile.durationMs,
    sampleCount: profile.hotSpots.length,
    foldedStacks: profile.foldedStacks,
    hotSpots: profile.hotSpots.map((entry) => ({
      symbol: entry.function,
      percentage: entry.flatPercent,
    })),
  };
}

export async function collectPython(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
  runner?: ExternalCommandRunner,
): Promise<void> {
  const { PythonProfiler } = await import("../../profilers/python.js");
  const python = new PythonProfiler({ config, ...(runner === undefined ? {} : { runner }) });
  try {
    report.sections.threads = (await python.dump(target)) as unknown as CheckupReport["sections"]["threads"];
  } catch (error) {
    degradations.push(
      degradation(
        "threads",
        error instanceof Error ? error.message : "py-spy dump failed",
        "Install py-spy and grant CAP_SYS_PTRACE, or use cProfile wrapping.",
      ),
    );
  }
  try {
    report.sections.cpu = await pythonCpuAsProfile(python, target, options.cpuDurationMs ?? 5000);
  } catch (error) {
    degradations.push(
      degradation("cpu", error instanceof Error ? error.message : "Python CPU record failed"),
    );
  }
}

export async function pythonCpuAsProfile(
  python: { record: (target: PerfTarget, options?: { durationMs?: number }) => Promise<{ durationMs: number; foldedStacks: string[]; hotSpots: Array<{ function: string; percentage: number }> }> },
  target: PerfTarget,
  durationMs: number,
): Promise<CheckupReport["sections"]["cpu"]> {
  const profile = await python.record(target, { durationMs });
  return {
    tool: "py-spy",
    durationMs: profile.durationMs,
    sampleCount: profile.foldedStacks.length,
    foldedStacks: profile.foldedStacks,
    hotSpots: profile.hotSpots.map((entry) => ({
      symbol: entry.function,
      percentage: entry.percentage,
    })),
  };
}

export async function collectNode(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
): Promise<void> {
  const { NodeProfiler } = await import("../../profilers/node.js");
  const node = new NodeProfiler({ config });
  try {
    report.sections.cpu = await node.cdpCpuProfile(target, {
      durationMs: options.cpuDurationMs ?? 5000,
    });
  } catch (error) {
    degradations.push(
      degradation(
        "cpu",
        error instanceof Error ? error.message : "CDP CPU sampling failed",
        "Launch node with --inspect to expose the CDP endpoint.",
      ),
    );
  }
  try {
    report.sections.memory = (await node.cdpHeapSnapshot(target)) as unknown as CheckupReport["sections"]["memory"];
  } catch (error) {
    degradations.push(
      degradation("memory", error instanceof Error ? error.message : "CDP heap snapshot failed"),
    );
  }
}

export async function collectNative(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
  runner?: ExternalCommandRunner,
): Promise<void> {
  degradations.push(
    degradation(
      "threads",
      "Native targets have no standalone thread-dump tool",
      "Use the LLDB session or gdb / eu-stack for stack capture.",
    ),
  );
  degradations.push(
    degradation(
      "memory",
      "Heap metric does not apply to native targets; use RSS for memory trend",
    ),
  );
  degradations.push(
    degradation(
      "gc",
      "GC metrics do not apply to native targets",
    ),
  );
  await collectCpu(report, degradations, target, options, config, runner);
  const { SystemProbe } = await import("../../analysis/system.js");
  const probe = new SystemProbe({ config, ...(runner === undefined ? {} : { runner }) });
  try {
    report.sections.io = await probe.io(target, { durationMs: 2000, includeSyscalls: false });
  } catch (error) {
    degradations.push(
      degradation("io", error instanceof Error ? error.message : "IO snapshot failed"),
    );
  }
}

export async function collectCpu(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
  runner?: ExternalCommandRunner,
): Promise<void> {
  if (options.includeCpuProfile === false) {
    return;
  }
  const { CpuProfiler } = await import("../../analysis/cpu.js");
  const cpu = new CpuProfiler({ config, ...(runner === undefined ? {} : { runner }) });
  try {
    report.sections.cpu = await cpu.profile(target, {
      durationMs: options.cpuDurationMs ?? 5000,
    });
  } catch (error) {
    degradations.push(
      degradation(
        "cpu",
        error instanceof Error ? error.message : "CPU sampling failed",
        "Check CAP_PERFMON and kernel.perf_event_paranoid; language profilers remain available.",
      ),
    );
  }
}
