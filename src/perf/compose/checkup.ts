/**
 * performanceCheckup — cross-runtime performancecheckup
 *
 * Dispatches memory / thread / GC / CPU collection by PerfTarget.runtime,
 * records degradations for skipped sections and evaluates the shared
 * Finding rule engine.
 */

import type { PerfConfig } from "../../types/config.js";
import type {
  CheckupReport,
  Degradation,
  Finding,
  PerfTarget,
} from "../types.js";
import { resolveRuntimeProvider } from "../runtime/index.js";
import type { RuntimeProfilerProvider } from "../runtime/provider.js";
import { evaluateRules, type RuleContext } from "./rules.js";

/** Options for performanceCheckup */
export interface CheckupOptions {
  cpuDurationMs?: number;
  gcDurationMs?: number;
  gcIntervalMs?: number;
  includeCpuProfile?: boolean;
  outputFile?: string;
  format?: "json" | "markdown";
  ruleOverrides?: Record<string, { threshold?: number; severity?: Finding["severity"] }>;
  timeout?: number;
}

export interface CheckupDeps {
  config?: Partial<PerfConfig>;
}

function degradation(
  capability: string,
  reason: string,
  suggestion?: string,
): Degradation {
  return {
    capability,
    reason,
    ...(suggestion === undefined ? {} : { suggestion }),
  };
}

/** Run a full performancecheckup for any runtime target */
export async function performanceCheckup(
  target: PerfTarget,
  options: CheckupOptions = {},
  deps: CheckupDeps = {},
): Promise<CheckupReport> {
  const config = deps.config ?? {};
  const degradations: Degradation[] = [];
  const report: CheckupReport = {
    target,
    generatedAt: new Date(),
    sections: {
      process: {
        pid: target.pid,
        runtime: target.runtime,
        cpuPercent: 0,
        rssBytes: 0,
        threadCount: 0,
      },
    },
    findings: [],
    degradations,
  };

  const { SystemProbe } = await import("../api/system.js");
  const probe = new SystemProbe({ config });
  try {
    report.sections.process = await probe.snapshot(target);
  } catch (error) {
    degradations.push(
      degradation(
        "process",
        error instanceof Error ? error.message : "Process snapshot failed",
        "Verify the PID exists and is accessible.",
      ),
    );
  }
  try {
    report.sections.system = await probe.system();
  } catch (error) {
    degradations.push(
      degradation(
        "system",
        error instanceof Error ? error.message : "System snapshot failed",
      ),
    );
  }

  const provider = resolveRuntimeProvider(target.runtime);
  const legacyRuntime =
    target.runtime === "jvm" ||
    target.runtime === "go" ||
    target.runtime === "python" ||
    target.runtime === "js";

  if (provider !== undefined && !legacyRuntime) {
    await collectFromProvider(report, degradations, target, options, config, provider);
  } else if (target.runtime === "jvm") {
    await collectJvm(report, degradations, target, options, config);
  } else if (target.runtime === "go") {
    await collectGo(report, degradations, target, options, config);
  } else if (target.runtime === "python") {
    await collectPython(report, degradations, target, options, config);
  } else if (target.runtime === "js") {
    await collectNode(report, degradations, target, options, config);
  } else {
    await collectNative(report, degradations, target, options, config);
  }

  if (
    provider === undefined &&
    target.runtime !== "jvm" &&
    options.includeCpuProfile === true
  ) {
    await collectCpu(report, degradations, target, options, config);
  }

  const context = buildRuleContext(report);
  report.findings = evaluateRules(context, options.ruleOverrides);

  if (options.outputFile !== undefined) {
    const { PerfReporter } = await import("../report.js");
    const reporter = new PerfReporter({ config });
    const format = options.format ?? "json";
    await reporter.save(report, { name: options.outputFile, format });
  }

  return report;
}

async function collectFromProvider(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
  provider: RuntimeProfilerProvider,
): Promise<void> {
  const context = { config };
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

function buildRuleContext(report: CheckupReport): RuleContext {  const sections = report.sections;
  const memory = sections.memory as
    | { heapUsage?: { used: number; max: number } }
    | { totalBytes?: number }
    | undefined;
  let heapUsedRatio: number | undefined;
  if (
    memory !== undefined &&
    typeof memory === "object" &&
    "heapUsage" in memory &&
    memory.heapUsage !== undefined
  ) {
    const usage = memory.heapUsage as { used: number; max: number };
    if (usage.max > 0) {
      heapUsedRatio = usage.used / usage.max;
    }
  }
  const gc = sections.gc as
    | { totalPauseMs?: number; totalGcCount?: number; pausePercent?: number }
    | undefined;
  const threads = sections.threads as
    | { threads?: Array<{ state: string }>; deadlocks?: unknown[]; total?: number }
    | Array<{ state?: string }>
    | undefined;
  const lock = sections.lock;
  const io = sections.io;
  const cpu = sections.cpu;
  const offCpu = sections.offCpu;
  return {
    heapUsedRatio,
    gcPausePercent:
      gc !== undefined && "pausePercent" in gc
        ? (gc.pausePercent as number | undefined)
        : undefined,
    gcTotalPauseMs:
      gc !== undefined && "totalPauseMs" in gc
        ? (gc.totalPauseMs as number | undefined)
        : undefined,
    deadlocks:
      Array.isArray(threads) || threads === undefined
        ? (lock?.deadlocks.length ?? 0)
        : ((threads.deadlocks as unknown[] | undefined)?.length ?? 0) +
          ((lock?.deadlocks.length ?? 0) > 0 ? lock?.deadlocks.length ?? 0 : 0),
    blockedRatio: blockedRatioOf(threads),
    unhandledCpu: cpu === undefined,
    offCpuMs: offCpu?.totalOffCpuMs,
    lockContentions: lock?.contentions.length,
    ioWaitMs: io === undefined ? undefined : io.durationMs,
    unknownRatio:
      cpu === undefined
        ? undefined
        : cpu.sampleCount === 0
          ? 0
          : cpu.hotSpots
              .filter((entry) => /unknown|0x[0-9a-f]+/i.test(entry.symbol))
              .reduce((sum, entry) => sum + entry.percentage, 0) / 100,
  };
}

async function collectJvm(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
): Promise<void> {
  const { HeapAnalyzer } = await import("../api/heap.js");
  const { ThreadDumper } = await import("../api/threads.js");
  const { GcMonitor } = await import("../api/gc.js");
  const heap = new HeapAnalyzer({ config });
  const threads = new ThreadDumper({ config });
  const gc = new GcMonitor({ config });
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
      const { isJstatdEndpoint, parseJstatdEndpoint } = await import("../remote.js");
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
    await collectCpu(report, degradations, target, options, config);
  }
}

async function collectGo(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
): Promise<void> {
  const { GoProfiler } = await import("../api/go.js");
  const go = new GoProfiler({ config });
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

async function goCpuAsProfile(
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

function blockedRatioOf(
  threads:
    | { threads?: Array<{ state: string }>; deadlocks?: unknown[] }
    | Array<{ state?: string }>
    | undefined,
): number | undefined {
  const list = Array.isArray(threads) ? threads : threads?.threads;
  if (list === undefined || list.length === 0) {
    return undefined;
  }
  const blocked = list.filter((entry) => entry.state === "BLOCKED").length;
  return blocked / list.length;
}

async function collectPython(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
): Promise<void> {
  const { PythonProfiler } = await import("../api/python.js");
  const python = new PythonProfiler({ config });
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

async function pythonCpuAsProfile(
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

async function collectNode(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
): Promise<void> {
  const { NodeProfiler } = await import("../api/node.js");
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

async function collectNative(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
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
  await collectCpu(report, degradations, target, options, config);
  const { SystemProbe } = await import("../api/system.js");
  const probe = new SystemProbe({ config });
  try {
    report.sections.io = await probe.io(target, { durationMs: 2000, includeSyscalls: false });
  } catch (error) {
    degradations.push(
      degradation("io", error instanceof Error ? error.message : "IO snapshot failed"),
    );
  }
}

async function collectCpu(
  report: CheckupReport,
  degradations: Degradation[],
  target: PerfTarget,
  options: CheckupOptions,
  config: Partial<PerfConfig>,
): Promise<void> {
  if (options.includeCpuProfile === false) {
    return;
  }
  const { CpuProfiler } = await import("../api/cpu.js");
  const cpu = new CpuProfiler({ config });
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
