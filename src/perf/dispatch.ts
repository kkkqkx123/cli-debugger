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
  checkupFormat?: "markdown" | "json";
}

function requireCommand(capability: string, options: DispatchOptions): string[] {
  if (options.command === undefined || options.command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Capability '${capability}' requires a command`,
      ["Pass the command to wrap, e.g. ['python', 'app.py']."],
    );
  }
  return options.command;
}

function requireOption(capability: string, key: string, value: string | undefined, hint: string): string {
  if (value === undefined || value.trim() === "") {
    throw new PerfError(PerfErrorCode.InvalidInput, `Capability '${capability}' requires ${key}`, [hint]);
  }
  return value;
}

/** Read a local input file for file-based, target-free capabilities */
async function readRequiredText(
  capability: string,
  flag: string,
  path: string,
): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Capability '${capability}' cannot read ${flag}: ${path}`,
      ["Check that the file exists and is readable."],
      { cause: error },
    );
  }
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

  switch (capabilityName) {
    case "doctor": {
      const { runDoctor } = await import("./diagnostics/doctor.js");
      return runDoctor({
        ...(target === undefined ? {} : { target }),
        config: analyzer.config,
      });
    }
    case "diagnose": {
      const { runDiagnose } = await import("./diagnostics/diagnose.js");
      return runDiagnose(t, {
        ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
        config: analyzer.config,
      });
    }
    case "cpu.profile":
      return analyzer.compose.cpuProfile(t, {
        durationMs: options.durationMs ?? 8000,
        ...(options.symbolize !== true ? {} : { symbolize: true as const }),
        ...(options.binary === undefined || options.binary.trim() === ""
          ? {}
          : { symbolBinary: options.binary.trim() }),
        ...(options.debuginfodUrl === undefined || options.debuginfodUrl.trim() === ""
          ? {}
          : { debuginfodUrl: options.debuginfodUrl.trim() }),
      });
    case "cpu.stat":
      return analyzer.cpu.stat(t, { durationMs: options.durationMs ?? 5000 });
    case "cpu.offcpu": {
      const durationMs = options.durationMs ?? 5000;
      const { resolveRuntimeProvider } = await import("./runtime/index.js");
      const provider = resolveRuntimeProvider(t.runtime);
      if (provider?.offCpu !== undefined) {
        const provided = await provider.offCpu(t, { durationMs }, {
          config: analyzer.config,
          ...(analyzer.commandRunner === undefined ? {} : { runner: analyzer.commandRunner }),
        });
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
    case "cpu.c2c":
      return analyzer.native.c2c(t, { durationMs: options.durationMs ?? 5000 });
    case "cpu.async":
      return analyzer.jvm.asyncCpu(t, {
        event: options.event ?? "cpu",
        durationMs: options.durationMs ?? 5000,
      });
    case "mem.heap":
      return analyzer.heap.inspect(t);
    case "mem.histo":
      return analyzer.heap.histogram(t, {
        live: options.live,
        ...(options.top === undefined ? {} : { top: options.top }),
      });
    case "mem.dump":
      return analyzer.heap.dump(t, options.file === undefined ? {} : { file: options.file });
    case "mem.diff":
      return analyzer.compose.heapDiff(t, {
        intervalMs: options.intervalMs ?? 10000,
        top: options.top ?? 20,
      });
    case "mem.profile":
      return analyzer.compose.memoryProfile(t, {
        durationMs: options.durationMs ?? 10000,
        ...(options.command === undefined ? {} : { command: options.command }),
      });
    case "thread.dump":
      return analyzer.threads.dump(t, { onlyDeadlocks: options.onlyDeadlocks });
    case "thread.hang":
      return analyzer.compose.hang(t, {
        samples: options.samples ?? 3,
        intervalMs: options.intervalMs ?? 3000,
      });
    case "thread.lock": {
      const allowed = ["auto", "jstack", "async-profiler", "perf-lock", "helgrind", "drd"] as const;
      const tool = allowed.includes(options.tool as never)
        ? (options.tool as (typeof allowed)[number])
        : "auto";
      return analyzer.compose.lock(t, {
        durationMs: options.durationMs ?? 5000,
        tool,
        ...(options.command === undefined ? {} : { command: options.command }),
      });
    }
    case "gc.sample":
      return analyzer.compose.gcAnalysis(t, {
        durationMs: options.durationMs ?? 10000,
        intervalMs: options.intervalMs ?? 1000,
        ...(options.log === undefined ? {} : { traceGcLog: options.log }),
      });
    case "gc.jfr":
      return analyzer.compose.jfrAnalysis(t, {
        durationMs: options.durationMs ?? 15000,
        ...(options.settings === undefined ? {} : { settings: options.settings }),
        ...(options.jmxUser === undefined ? {} : { jmxUser: options.jmxUser }),
        ...(options.jmxPassword === undefined ? {} : { jmxPassword: options.jmxPassword }),
      });
    case "trace.run":
      return analyzer.compose.traceAnalysis(t, {
        durationMs: options.durationMs ?? 5000,
        ...(options.file === undefined ? {} : { file: options.file }),
      });
    case "io.profile":
      return analyzer.compose.ioProfile(t, {
        durationMs: options.durationMs ?? 5000,
        top: options.top ?? 20,
      });
    case "syscall.summary":
      return analyzer.syscall.summary(t, { durationMs: options.durationMs ?? 5000 });
    case "system.snapshot": {
      const [processSnapshot, systemSnapshot, cgroup] = await Promise.all([
        analyzer.system.snapshot(t),
        analyzer.system.system(),
        analyzer.system.cgroup(t),
      ]);
      return { process: processSnapshot, system: systemSnapshot, cgroup };
    }
    case "vm.jinfo":
      return analyzer.jvm.jinfo(t);
    case "vm.nmt":
      return analyzer.jvm.nativeMemory(t);
    case "vm.jattach":
      return analyzer.jvm.jattach(t, { command: options.cmd ?? "threaddump" });
    case "checkup":
      return analyzer.compose.checkup(t, {
        cpuDurationMs: options.durationMs ?? 5000,
        ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
        format: options.checkupFormat ?? "json",
      });
    case "baseline":
      return analyzer.compose.baseline(t, {
        capture: options.capture ?? "full",
        ...(options.baselineFile === undefined ? {} : { baselineFile: options.baselineFile }),
        ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      });
    case "benchmark.compare": {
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
      const [{ parseBenchmarkResult }, { compareBenchmarkResults }] = await Promise.all([
        import("./parsers/common/benchmark.js"),
        import("./compose/benchmark-compare.js"),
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
    case "profile.diff": {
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
        import("./parsers/common/profile-input.js"),
        import("./compose/cpu-diff.js"),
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
    case "symbolize": {
      const foldedPath = requireOption(
        capabilityName,
        "--folded",
        options.folded,
        "Pass a folded-stacks file.",
      );
      const { parseCpuProfileInput } = await import("./parsers/common/profile-input.js");
      const profile = parseCpuProfileInput(
        await readRequiredText(capabilityName, "--folded", foldedPath),
        foldedPath,
      );
      return analyzer.native.symbolizeProfile(profile, undefined, {
        ...(options.binary === undefined ? {} : { binary: options.binary }),
        ...(options.debuginfodUrl === undefined ? {} : { debuginfodUrl: options.debuginfodUrl }),
      });
    }
    case "go.bench": {
      const packages = options.command === undefined || options.command.length === 0 ? ["./..."] : options.command;
      const profiles = (options.profiles ?? "cpu")
        .split(",")
        .map((entry) => entry.trim()) as Array<"cpu" | "mem" | "block" | "mutex">;
      return analyzer.goTrace.bench(packages, {
        ...(options.benchTime === undefined ? {} : { benchTime: options.benchTime }),
        profiles,
      });
    }
    case "go.benchstat": {
      const packages =
        options.command === undefined || options.command.length === 0 ? ["./..."] : options.command;
      return analyzer.goTrace.benchStat(packages, {
        ...(options.benchTime === undefined ? {} : { benchTime: options.benchTime }),
      });
    }
    case "go.gctrace": {
      return analyzer.goTrace.gctrace(requireCommand(capabilityName, options), {
        ...(options.gogc === undefined ? {} : { gogc: options.gogc }),
      });
    }
    case "rust.bench":
      return analyzer.rust.bench(options.dir ?? process.cwd());
    case "go.cpu":
      return analyzer.go.cpu(t, { durationMs: options.durationMs ?? 5000 });
    case "go.heap":
      return analyzer.go.heap(t);
    case "go.goroutine":
      return analyzer.go.goroutine(t);
    case "go.block":
      return analyzer.go.block(t);
    case "go.mutex":
      return analyzer.go.mutex(t);
    case "go.trace":
      return analyzer.compose.traceAnalysis(t, {
        durationMs: options.durationMs ?? 5000,
        ...(options.file === undefined ? {} : { file: options.file }),
      });
    case "python.dump":
      return analyzer.python.dump(t);
    case "python.record":
      return analyzer.python.record(t, { durationMs: options.durationMs ?? 8000 });
    case "python.instrument": {
      const command = requireCommand(capabilityName, options);
      return analyzer.python.pyinstrument(command);
    }
    case "python.scalene": {
      const command = requireCommand(capabilityName, options);
      return analyzer.python.scalene(command);
    }
    case "python.line": {
      const command = requireCommand(capabilityName, options);
      return analyzer.python.lineProfile(command);
    }
    case "python.viztracer": {
      const command = requireCommand(capabilityName, options);
      return analyzer.python.viztracer(command, {
        ...(options.out === undefined ? {} : { outputFile: options.out }),
      });
    }
    case "python.memray": {
      if (options.file !== undefined && options.file.trim() !== "") {
        const { parseMemrayJson } = await import("./parsers/python/memray.js");
        const text = await readRequiredText(capabilityName, "--file", options.file);
        return parseMemrayJson(text, { file: options.file });
      }
      return analyzer.python.memray(requireCommand(capabilityName, options), {
        ...(options.out === undefined ? {} : { outputFile: options.out }),
      });
    }
    case "python.tracemalloc": {
      return analyzer.python.tracemalloc(requireCommand(capabilityName, options));
    }
    case "python.gc": {
      return analyzer.python.gcStats(requireCommand(capabilityName, options));
    }
    case "php.trace": {
      return analyzer.php.trace(requireCommand(capabilityName, options), {
        ...(options.out === undefined ? {} : { outputDir: options.out }),
      });
    }
    case "jvm.jmh": {
      if (options.file !== undefined && options.file.trim() !== "") {
        const { parseJmhResult } = await import("./parsers/jvm/jmh.js");
        return parseJmhResult(
          await readRequiredText(capabilityName, "--file", options.file),
          options.file,
        );
      }
      return analyzer.jvm.jmh(requireCommand(capabilityName, options));
    }
    case "jvm.jfr.events": {
      if (options.file !== undefined && options.file.trim() !== "") {
        return analyzer.jvm.jfrEvents(options.file);
      }
      if (target === undefined) {
        throw new PerfError(
          PerfErrorCode.InvalidTarget,
          `Capability '${capabilityName}' requires a target when --file is omitted`,
          ["Pass --file with an existing .jfr recording, or resolve a JVM target."],
        );
      }
      const { captureJfrEvents } = await import("./tools/jfr.js");
      return captureJfrEvents(t, {
        durationMs: options.durationMs ?? 15000,
        ...(options.settings === undefined ? {} : { settings: options.settings }),
        ...(analyzer.commandRunner === undefined ? {} : { runner: analyzer.commandRunner }),
      });
    }
    case "go.pprof.diff": {
      const baselinePath = requireOption(
        capabilityName,
        "--baseline-file",
        options.baselineFile,
        "Pass a baseline pprof input (pprof -top text, folded stacks or CpuProfile JSON).",
      );
      const currentPath = requireOption(
        capabilityName,
        "--file",
        options.file,
        "Pass a current pprof input.",
      );
      const [{ parsePprofDiffInput }, { cpuDiff }] = await Promise.all([
        import("./parsers/common/profile-input.js"),
        import("./compose/cpu-diff.js"),
      ]);
      const [baselineText, currentText] = await Promise.all([
        readRequiredText(capabilityName, "--baseline-file", baselinePath),
        readRequiredText(capabilityName, "--file", currentPath),
      ]);
      return cpuDiff(
        parsePprofDiffInput(baselineText, baselinePath),
        parsePprofDiffInput(currentText, currentPath),
        { ...(options.top === undefined ? {} : { top: options.top }) },
      );
    }
    case "node.heap.diff": {
      const baselinePath = requireOption(
        capabilityName,
        "--baseline-file",
        options.baselineFile,
        "Pass a baseline .heapsnapshot file.",
      );
      const currentPath = requireOption(
        capabilityName,
        "--file",
        options.file,
        "Pass a current .heapsnapshot file.",
      );
      const [{ parseHeapSnapshot }, { diffHistograms }] = await Promise.all([
        import("./parsers/node/heap-snapshot.js"),
        import("./compose/heap-diff.js"),
      ]);
      const [baselineText, currentText] = await Promise.all([
        readRequiredText(capabilityName, "--baseline-file", baselinePath),
        readRequiredText(capabilityName, "--file", currentPath),
      ]);
      return diffHistograms(
        parseHeapSnapshot(baselineText, { file: baselinePath }),
        parseHeapSnapshot(currentText, { file: currentPath }),
        { runtime: "js", ...(options.top === undefined ? {} : { top: options.top }) },
      );
    }
    case "dotnet.bench": {
      return analyzer.dotnet.bench({
        ...(options.file === undefined ? {} : { file: options.file }),
        ...(options.command === undefined ? {} : { command: options.command }),
      });
    }
    case "dotnet.gcdump.diff": {
      const baselinePath = requireOption(
        capabilityName,
        "--baseline-file",
        options.baselineFile,
        "Pass a baseline .gcdump file.",
      );
      const currentPath = requireOption(
        capabilityName,
        "--file",
        options.file,
        "Pass a current .gcdump file.",
      );
      const [{ parseGcdumpFile }, { diffHistograms }] = await Promise.all([
        import("./parsers/dotnet/gcdump.js"),
        import("./compose/heap-diff.js"),
      ]);
      const [baselineText, currentText] = await Promise.all([
        readRequiredText(capabilityName, "--baseline-file", baselinePath),
        readRequiredText(capabilityName, "--file", currentPath),
      ]);
      return diffHistograms(
        parseGcdumpFile(baselineText, { file: baselinePath }),
        parseGcdumpFile(currentText, { file: currentPath }),
        { runtime: "dotnet", ...(options.top === undefined ? {} : { top: options.top }) },
      );
    }
    case "dotnet.sos": {
      return analyzer.dotnet.sos(t, {
        file: requireOption(
          capabilityName,
          "--file",
          options.file,
          "Pass a process dump file collected with dotnet.dump.",
        ),
        ...(options.cmd === undefined ? {} : { cmd: options.cmd }),
      });
    }
    case "dotnet.trace.providers":
      return analyzer.dotnet.listTraceProviders();
    case "native.gprof": {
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
    case "native.perf.mem":
      return analyzer.native.perfMem(t, { durationMs: options.durationMs ?? 5000 });
    case "native.perf.sched":
      return analyzer.native.perfSched(t, { durationMs: options.durationMs ?? 5000 });
    case "native.eu-stack":
      return analyzer.native.euStack(t);
    case "native.pstack":
      return analyzer.native.pstack(t);
    case "native.bpftrace": {
      const script = requireOption(
        capabilityName,
        "--script",
        options.script,
        "Pass a bpftrace one-liner program.",
      );
      return analyzer.native.bpftrace(t, { script });
    }
    case "native.bcc": {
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
    case "node.cpu":
      return analyzer.node.cdpCpuProfile(t, { durationMs: options.durationMs ?? 8000 });
    case "node.heap":
      return analyzer.node.cdpHeapSnapshot(t);
    case "node.gc":
      return analyzer.node.parseGcLog(
        requireOption(capabilityName, "--log", options.log, "Pass a Node --trace-gc log file."),
      );
    case "node.report":
      return analyzer.nodeDiagnostics.report(t);
    case "node.loop":
      return analyzer.nodeDiagnostics.eventLoopDelay(t, { durationMs: options.durationMs ?? 5000 });
    case "node.snapshot":
      return analyzer.nodeDiagnostics.heapSnapshot(t);
    case "node.prof": {
      if (options.file !== undefined && options.file.trim() !== "") {
        return analyzer.node.parseProfProcess(options.file);
      }
      return analyzer.node.profProcess(requireCommand(capabilityName, options));
    }
    case "rust.cpu":
      return analyzer.rust.cpu(t, { durationMs: options.durationMs ?? 5000 });
    case "rust.heap":
      return analyzer.rust.heap(t);
    case "rust.flame":
      return analyzer.rust.flamegraph(t.pid, options.out === undefined ? {} : { outputFile: options.out });
    case "dotnet.cpu":
      return analyzer.dotnet.cpu(t, { durationMs: options.durationMs ?? 5000 });
    case "dotnet.heap":
      return analyzer.dotnet.heap(t);
    case "dotnet.gc":
      return analyzer.dotnet.gc(t, { durationMs: options.durationMs ?? 5000 });
    case "dotnet.threads":
      return analyzer.dotnet.threads(t);
    case "dotnet.counters":
      return analyzer.dotnet.counters(t, { durationMs: options.durationMs ?? 5000 });
    case "dotnet.dump":
      return analyzer.dotnet.dump(t, options.outputFile === undefined ? {} : { outputFile: options.outputFile });
    case "ruby.cpu":
      return analyzer.ruby.cpu(t, { durationMs: options.durationMs ?? 8000 });
    case "ruby.dump":
      return analyzer.ruby.dump(t);
    case "ruby.memory": {
      const command = requireCommand(capabilityName, options);
      return analyzer.ruby.memory(command);
    }
    case "ruby.instrument": {
      const command = requireCommand(capabilityName, options);
      return analyzer.ruby.instrument(command, {
        tool: options.tool === "ruby-prof" || options.tool === "memory_profiler" ? options.tool : "stackprof",
        mode: options.mode ?? "cpu",
        ...(options.out === undefined ? {} : { outputFile: options.out }),
      });
    }
    case "ruby.callgrind": {
      const command = requireCommand(capabilityName, options);
      return analyzer.ruby.callgrind(command, {
        ...(options.out === undefined ? {} : { outputFile: options.out }),
      });
    }
    case "php.cpu":
      return analyzer.php.cpu(t, {
        durationMs: options.durationMs ?? 5000,
        ...(options.command === undefined ? {} : { command: options.command }),
      });
    case "php.dump":
      return analyzer.php.dump(t);
    case "php.memory": {
      const command = requireCommand(capabilityName, options);
      return analyzer.php.memory(command, {
        ...(options.out === undefined ? {} : { outputDir: options.out }),
      });
    }
    case "php.xdebug": {
      const command = requireCommand(capabilityName, options);
      return analyzer.php.xdebug(command);
    }
    case "native.memcheck": {
      const command = requireCommand(capabilityName, options);
      return analyzer.memory.memcheck(command);
    }
    case "native.callgrind": {
      const command = requireCommand(capabilityName, options);
      return analyzer.native.callgrind(command);
    }
    case "native.massif": {
      const command = requireCommand(capabilityName, options);
      return analyzer.memory.massif(command);
    }
    case "native.drd": {
      const command = requireCommand(capabilityName, options);
      return analyzer.compose.lock(t, {
        durationMs: options.durationMs ?? 5000,
        tool: "drd",
        command,
      });
    }
    case "native.gperftools": {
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
    case "native.cachegrind": {
      const command = requireCommand(capabilityName, options);
      return analyzer.native.cachegrind(command);
    }
    case "native.helgrind": {
      const command = requireCommand(capabilityName, options);
      return analyzer.native.helgrind(command);
    }
    case "native.symbols":
      return analyzer.native.symbolQuality(t);
    case "native.gdbstack":
      return analyzer.native.gdbStack(t);
    case "flame.render": {
      const folded = requireOption(capabilityName, "--folded", options.folded, "Pass a folded-stacks file.");
      const { readFile } = await import("node:fs/promises");
      const { renderFlamegraphSvg } = await import("./output/visualize.js");
      const content = await readFile(folded, "utf8");
      return renderFlamegraphSvg(content, options.out === undefined ? {} : { outFile: options.out });
    }
    case "speedscope.convert": {
      const folded = requireOption(capabilityName, "--folded", options.folded, "Pass a folded-stacks file.");
      const { readFile } = await import("node:fs/promises");
      const { saveSpeedscope } = await import("./output/visualize.js");
      const content = await readFile(folded, "utf8");
      return saveSpeedscope(content, options.out === undefined ? {} : { outFile: options.out });
    }
    case "push.continuous": {
      const { readFile } = await import("node:fs/promises");
      const { pushFoldedStacks, pushPyroscope } = await import("./continuous.js");
      if (options.folded !== undefined) {
        const content = await readFile(options.folded, "utf8");
        if (options.url !== undefined) {
          return pushFoldedStacks(content, { url: options.url, name: options.app ?? "cpu" });
        }
        if (options.server !== undefined) {
          return pushPyroscope(content, { serverAddress: options.server, appName: options.app ?? "cpu" });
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
        return pushPyroscope({ pprofFile: options.pprof }, {
          serverAddress: options.server,
          appName: options.app ?? "cpu",
        });
      }
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "Capability 'push.continuous' requires folded or pprof input",
        ["Provide an input file with folded or pprof."],
      );
    }
    default:
      throw new PerfError(
        PerfErrorCode.NotImplemented,
        `Capability '${capabilityName}' has no dispatcher`,
        ["Run `dap perf list` to see all capabilities."],
      );
  }
}
