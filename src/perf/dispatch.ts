/**
 * Perf capability dispatcher
 *
 * Maps a canonical capability name to a PerfAnalyzer call so both the SDK and
 * (later) the CLI share one dispatch table. The defaults below intentionally
 * mirror the CLI `run` command defaults so programmatic and CLI runs of the same
 * capability produce the same sampling window.
 *
 * This module depends only on the perf domain. It never imports from `src/cli`.
 */

import type { PerfAnalyzer } from "./analysis/analyzer.js";
import type { PerfTarget } from "./types/index.js";
import { getPerfCapability } from "./catalog/index.js";
import { PerfError, PerfErrorCode } from "./errors.js";
import { HANDLERS } from "./dispatch/handlers/index.js";
import type { DispatchContext } from "./dispatch/context.js";

/** Capabilities that do not require a resolved target */
const TARGET_FREE_CAPABILITIES: readonly string[] = [
  "doctor",
  "flame.render",
  "speedscope.convert",
  "push.continuous",
  "python.instrument",
  "python.scalene",
  "python.line",
  "python.viztracer",
  "native.memcheck",
  "native.callgrind",
  "native.massif",
  "native.heaptrack",
  "native.dhat",
  "native.annotate",
  "native.perf.script",
  "native.drd",
  "benchmark.compare",
  "profile.diff",
  "symbolize",
  "go.benchstat",
  "go.gctrace",
  "node.prof",
  "ruby.callgrind",
  "python.memray",
  "python.tracemalloc",
  "python.gc",
  "php.trace",
  "jvm.jmh",
  "jvm.jfr.events",
  "go.pprof.diff",
  "node.heap.diff",
  "dotnet.bench",
  "dotnet.gcdump.diff",
  "dotnet.sos",
  "dotnet.trace.providers",
  "native.gprof",
  "ruby.memory",
  "ruby.instrument",
  "php.memory",
  "php.xdebug",
  "native.cachegrind",
  "native.helgrind",
  "node.gc",
  "go.bench",
  "rust.bench",
];

/** Remote execution kind for capability gating */
export type RemoteRunnerKind = "ssh" | "daemon";

/** How a capability behaves when executed through a remote runner */
export interface RemoteSupport {
  /** Allowed through an SSH endpoint (commands run on the target host) */
  ssh: boolean;
  /** Allowed through a daemon that owns the target */
  daemon: boolean;
  /** Routes commands through the injected ExternalCommandRunner */
  runner: boolean;
  /** Reads artifacts produced on the target host (needs runner.readFile) */
  artifacts?: boolean;
  /** Endpoint-based sampling (CDP / pprof / JMX): no runner or local files */
  endpoint?: boolean;
}

/**
 * Remote execution support table.
 *
 * `ssh` / `daemon` describe whether the capability can run remotely at all.
 * Command-based capabilities require `runner`; endpoint-based ones reach the
 * target directly and need no runner. File-producing capabilities are only
 * enabled once artifact reads go through `runner.readFile` (R1).
 */
export const REMOTE_SUPPORT: Readonly<Record<string, RemoteSupport>> = {
  // Command-based sampling over stdout
  "cpu.stat": { ssh: true, daemon: true, runner: true },
  "cpu.offcpu": { ssh: true, daemon: true, runner: true },
  "cpu.c2c": { ssh: true, daemon: true, runner: true },
  "syscall.summary": { ssh: true, daemon: true, runner: true },
  "vm.jinfo": { ssh: true, daemon: true, runner: true },
  "vm.nmt": { ssh: true, daemon: true, runner: true },
  "vm.jattach": { ssh: true, daemon: true, runner: true },
  "python.dump": { ssh: true, daemon: true, runner: true },
  "python.instrument": { ssh: true, daemon: true, runner: true },
  "python.scalene": { ssh: true, daemon: true, runner: true },
  "python.line": { ssh: true, daemon: true, runner: true },
  "python.viztracer": { ssh: true, daemon: true, runner: true },
  "go.benchstat": { ssh: true, daemon: true, runner: true },
  "go.gctrace": { ssh: true, daemon: true, runner: true },
  "ruby.callgrind": { ssh: true, daemon: true, runner: true, artifacts: true },
  "rust.cpu": { ssh: true, daemon: true, runner: true },
  "rust.heap": { ssh: true, daemon: true, runner: true },
  "rust.flame": { ssh: true, daemon: true, runner: true },
  "dotnet.cpu": { ssh: true, daemon: true, runner: true },
  "dotnet.heap": { ssh: true, daemon: true, runner: true },
  "dotnet.gc": { ssh: true, daemon: true, runner: true },
  "dotnet.threads": { ssh: true, daemon: true, runner: true },
  "dotnet.counters": { ssh: true, daemon: true, runner: true },
  "dotnet.dump": { ssh: true, daemon: true, runner: true },
  "ruby.cpu": { ssh: true, daemon: true, runner: true },
  "ruby.dump": { ssh: true, daemon: true, runner: true },
  "php.cpu": { ssh: true, daemon: true, runner: true },
  "php.dump": { ssh: true, daemon: true, runner: true },
  "native.memcheck": { ssh: true, daemon: true, runner: true },
  "native.callgrind": { ssh: true, daemon: true, runner: true, artifacts: true },
  "native.massif": { ssh: true, daemon: true, runner: true, artifacts: true },
  "native.drd": { ssh: true, daemon: true, runner: true },
  "native.gperftools": { ssh: true, daemon: true, runner: true },
  "native.heaptrack": { ssh: true, daemon: true, runner: true, artifacts: true },
  "native.dhat": { ssh: true, daemon: true, runner: true, artifacts: true },
  "native.perf.top": { ssh: true, daemon: true, runner: true },
  "native.annotate": { ssh: true, daemon: true, runner: true, artifacts: true },
  "native.perf.script": { ssh: true, daemon: true, runner: true, artifacts: true },
  "native.perf.trace": { ssh: true, daemon: true, runner: true },
  "native.ftrace": { ssh: true, daemon: true, runner: true },
  "syscall.library": { ssh: true, daemon: true, runner: true },
  "native.symbols": { ssh: true, daemon: true, runner: true },
  "native.gdbstack": { ssh: true, daemon: true, runner: true },

  // Command-based sampling that reads an artifact produced on the target
  "cpu.profile": { ssh: true, daemon: true, runner: true, artifacts: true },
  "cpu.async": { ssh: true, daemon: true, runner: true, artifacts: true },
  "mem.heap": { ssh: true, daemon: true, runner: true },
  "mem.histo": { ssh: true, daemon: true, runner: true },
  "mem.dump": { ssh: false, daemon: true, runner: true },
  "mem.diff": { ssh: true, daemon: true, runner: true },
  "mem.profile": { ssh: true, daemon: true, runner: true, artifacts: true },
  "thread.dump": { ssh: true, daemon: true, runner: true },
  "thread.hang": { ssh: true, daemon: true, runner: true },
  "thread.lock": { ssh: true, daemon: true, runner: true, artifacts: true },
  "gc.sample": { ssh: true, daemon: true, runner: true },
  "gc.jfr": { ssh: true, daemon: true, runner: true },
  "trace.run": { ssh: true, daemon: true, runner: true },
  "io.profile": { ssh: true, daemon: true, runner: true },
  "system.snapshot": { ssh: true, daemon: true, runner: true },
  "diagnose": { ssh: true, daemon: true, runner: true },
  "checkup": { ssh: true, daemon: true, runner: true },
  "baseline": { ssh: true, daemon: true, runner: true },
  "python.record": { ssh: true, daemon: true, runner: true, artifacts: true },

  // Benchmarks keep their artifacts on the host; local scanning is not remote-safe
  "go.bench": { ssh: false, daemon: false, runner: true },
  "rust.bench": { ssh: false, daemon: false, runner: true },

  // Endpoint-based sampling: no runner, no local artifact reads
  "go.cpu": { ssh: true, daemon: true, runner: false, endpoint: true },
  "go.heap": { ssh: true, daemon: true, runner: false, endpoint: true },
  "go.goroutine": { ssh: true, daemon: true, runner: false, endpoint: true },
  "go.block": { ssh: true, daemon: true, runner: false, endpoint: true },
  "go.mutex": { ssh: true, daemon: true, runner: false, endpoint: true },
  "go.trace": { ssh: true, daemon: true, runner: false, endpoint: true },
  "node.cpu": { ssh: true, daemon: true, runner: false, endpoint: true },
  "node.heap": { ssh: true, daemon: true, runner: false, endpoint: true },
  "node.report": { ssh: true, daemon: true, runner: false, endpoint: true },
  "node.loop": { ssh: true, daemon: true, runner: false, endpoint: true },
  "node.snapshot": { ssh: true, daemon: true, runner: false, endpoint: true },
  "node.gc": { ssh: false, daemon: false, runner: false },
  "ruby.memory": { ssh: false, daemon: false, runner: false },
  "ruby.instrument": { ssh: false, daemon: false, runner: false },
  "php.memory": { ssh: false, daemon: false, runner: false },
  "php.xdebug": { ssh: false, daemon: false, runner: false },
  "php.trace": { ssh: false, daemon: false, runner: false },
  "python.memray": { ssh: true, daemon: true, runner: true, artifacts: true },
  "python.tracemalloc": { ssh: true, daemon: true, runner: true },
  "python.gc": { ssh: true, daemon: true, runner: true },
  "jvm.jmh": { ssh: false, daemon: false, runner: true },
  "jvm.jfr.events": { ssh: true, daemon: true, runner: true, artifacts: true },
  "go.pprof.diff": { ssh: true, daemon: true, runner: true, artifacts: true },
  "node.heap.diff": { ssh: true, daemon: true, runner: true, artifacts: true },
  "dotnet.bench": { ssh: false, daemon: false, runner: true },
  "dotnet.gcdump.diff": { ssh: true, daemon: true, runner: true, artifacts: true },
  "dotnet.sos": { ssh: true, daemon: true, runner: true },
  "dotnet.trace.providers": { ssh: false, daemon: false, runner: true },
  "native.gprof": { ssh: true, daemon: true, runner: true, artifacts: true },
  "native.perf.mem": { ssh: true, daemon: true, runner: true },
  "native.perf.sched": { ssh: true, daemon: true, runner: true },
  "native.eu-stack": { ssh: true, daemon: true, runner: true },
  "native.pstack": { ssh: true, daemon: true, runner: true },
  "native.bpftrace": { ssh: true, daemon: true, runner: true },
  "native.bcc": { ssh: true, daemon: true, runner: true },
  "native.cachegrind": { ssh: false, daemon: false, runner: false },
  "native.helgrind": { ssh: false, daemon: false, runner: false },
};

/** Whether a capability needs a resolved performance target */
export function capabilityNeedsTarget(name: string): boolean {
  return !TARGET_FREE_CAPABILITIES.includes(name);
}

/** Whether a capability honors an injected remote (SSH / daemon) runner */
export function capabilitySupportsRemoteRunner(name: string): boolean {
  return REMOTE_SUPPORT[name]?.runner === true;
}

/** Whether a capability can execute through the given remote runner kind */
export function capabilitySupportsRemote(name: string, kind: RemoteRunnerKind): boolean {
  const support = REMOTE_SUPPORT[name];
  if (support === undefined) {
    return false;
  }
  return kind === "ssh" ? support.ssh : support.daemon;
}

/** Build the explicit error raised when a remote runner cannot run a capability */
export function unsupportedRemoteError(name: string, kind: RemoteRunnerKind): PerfError {
  return new PerfError(
    PerfErrorCode.UnsupportedPlatform,
    `Capability '${name}' cannot run through an ${kind === "ssh" ? "SSH" : "daemon"} runner`,
    kind === "ssh"
      ? [
          "Use an endpoint-based target (pprof, CDP or JMX) for remote sampling,",
          "run the capability on the target host, or remove the SSH runner to sample locally.",
        ]
      : [
          "Run the capability on the target host, or use a supported capability.",
          "Endpoint-based targets (pprof / CDP / JMX) work without a runner.",
        ],
  );
}

/** Options accepted by dispatchPerfCapability. Numeric values are resolved. */
export interface DispatchOptions {
  durationMs?: number;
  intervalMs?: number;
  top?: number;
  live?: boolean;
  event?: "cpu" | "wall" | "alloc" | "lock";
  tool?: string;
  mode?: "cpu" | "wall" | "object";
  cmd?: string;
  onlyDeadlocks?: boolean;
  samples?: number;
  log?: string;
  settings?: string;
  jmxUser?: string;
  jmxPassword?: string;
  capture?: "cpu" | "memory" | "gc" | "system" | "full";
  file?: string;
  baselineFile?: string;
  outputFile?: string;
  out?: string;
  dir?: string;
  benchTime?: string;
  /** Target GC percentage override for go.gctrace (maps to GOGC) */
  gogc?: number;
  profiles?: string;
  folded?: string;
  pprof?: string;
  url?: string;
  server?: string;
  app?: string;
  command?: string[];
  /** Extra arguments for tool integrations that pass through directly */
  args?: string[];
  script?: string;
  symbolize?: boolean;
  binary?: string;
  debuginfodUrl?: string;
  /** Symbol filter for native.annotate */
  symbol?: string;
  /** Export form for native.perf.script */
  scriptFormat?: "raw" | "folded";
  /** ftrace tracer for native.ftrace */
  tracer?: "function" | "function_graph";
  checkupFormat?: "markdown" | "json";
}

/**
 * Dispatch one canonical capability against a PerfAnalyzer.
 *
 * @param analyzer  The perf analyzer selected by the caller
 * @param capabilityName  Canonical capability name (validated by the caller)
 * @param target  Resolved target, or undefined for target-free capabilities
 * @param options  Sampling / IO options
 */
export async function dispatchPerfCapability(
  analyzer: PerfAnalyzer,
  capabilityName: string,
  target: PerfTarget | undefined,
  options: DispatchOptions = {},
): Promise<unknown> {
  const t = target as PerfTarget;
  if (getPerfCapability(capabilityName) === undefined) {
    throw new PerfError(
      PerfErrorCode.NotImplemented,
      `Capability '${capabilityName}' has no dispatcher`,
      ["Run `dap perf list` to see all capabilities."],
    );
  }
  const needTarget = capabilityNeedsTarget(capabilityName);
  if (needTarget && target === undefined) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `Capability '${capabilityName}' requires a performance target`,
      ["Resolve a target first, e.g. perf.resolve({ pid }) or perf.run(name, pid)."],
    );
  }

  const context: DispatchContext = { analyzer, capabilityName, target, t, options };
  const handler = HANDLERS[capabilityName];
  if (handler === undefined) {
    throw new PerfError(
      PerfErrorCode.NotImplemented,
      `Capability '${capabilityName}' has no dispatcher`,
      ["Run `dap perf list` to see all capabilities."],
    );
  }
  return handler(context);
}
