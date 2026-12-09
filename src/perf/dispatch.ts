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

/**
 * Capabilities that actually route external commands through the injected
 * ExternalCommandRunner (SSH / daemon). Kept in sync with the runner injection
 * points in PerfAnalyzer (rust/dotnet/ruby/php/native + cpu symbolization).
 * Anything outside this set executes locally even when a remote runner is set,
 * so PerfClient.run refuses to pretend otherwise.
 */
const REMOTE_RUNNER_CAPABILITIES: readonly string[] = [
  "cpu.stat",
  "cpu.c2c",
  "cpu.async",
  "syscall.summary",
  "vm.jinfo",
  "vm.nmt",
  "vm.jattach",
  "python.dump",
  "python.record",
  "python.instrument",
  "python.scalene",
  "python.line",
  "rust.cpu",
  "rust.heap",
  "rust.flame",
  "rust.bench",
  "dotnet.cpu",
  "dotnet.heap",
  "dotnet.gc",
  "dotnet.threads",
  "dotnet.counters",
  "dotnet.dump",
  "ruby.cpu",
  "ruby.dump",
  "ruby.memory",
  "ruby.instrument",
  "php.cpu",
  "php.dump",
  "php.memory",
  "php.xdebug",
  "native.cachegrind",
  "native.helgrind",
  "native.symbols",
  "native.gdbstack",
];

/** Whether a capability needs a resolved performance target */
export function capabilityNeedsTarget(name: string): boolean {
  return !TARGET_FREE_CAPABILITIES.includes(name);
}

/** Whether a capability honors an injected remote (SSH / daemon) runner */
export function capabilitySupportsRemoteRunner(name: string): boolean {
  return REMOTE_RUNNER_CAPABILITIES.includes(name);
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
  profiles?: string;
  folded?: string;
  pprof?: string;
  url?: string;
  server?: string;
  app?: string;
  command?: string[];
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
        const provided = await provider.offCpu(t, { durationMs }, { config: analyzer.config });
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
