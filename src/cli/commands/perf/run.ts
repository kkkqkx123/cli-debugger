import type { Command, PerfCapability, PerfCommandContext, PerfTarget, PerfTargetOptions } from "./shared.js";
import { targetFlags } from "./meta.js";

type Shared = typeof import("./shared.js");

/** Perf-domain helpers load on first execution, not at registration time. */
const loadShared = (): Promise<Shared> => import("./shared.js");

export function registerRunCommands(perf: Command, context: PerfCommandContext): void {
  // ─── Canonical capability dispatcher ────────────────────────────────────

  const runCapability = async (
    capability: PerfCapability,
    options: PerfTargetOptions,
  ): Promise<unknown> => {
    const {
      PerfError,
      PerfErrorCode,
      createAnalyzer,
      parseDurationMs,
      perfCommandState,
      requireWrappedCommand,
      resolveTarget,
      runDoctor,
      toInt,
    } = await loadShared();
    const analyzer = createAnalyzer(
      capability.destructive === true ? { ...options, allowDestructive: true } : options,
      context,
    );
    const needsTarget = ![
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
    ].includes(capability.name);
    const target = needsTarget ? await resolveTarget(options, context) : undefined;
    const t = target as PerfTarget;

    switch (capability.name) {
      case "doctor": {
        const report = await runDoctor({
          config: analyzer.config,
          ...(target === undefined ? {} : { target }),
        });
        return report;
      }
      case "diagnose": {
        const { runDiagnose } = await import("../../../perf/diagnostics/diagnose.js");
        return runDiagnose(t, {
          ...(options.scenario === undefined ? {} : { scenario: options.scenario }),
          ...(options.duration === undefined ? {} : { durationMs: parseDurationMs(options.duration, 3000) }),
          config: analyzer.config,
        });
      }
      case "cpu.profile":
        return analyzer.compose.cpuProfile(t, {
          durationMs: parseDurationMs(options.duration, 8000),
          ...(options.symbolize !== true ? {} : { symbolize: true as const }),
          ...(options.binary === undefined || options.binary.trim() === "" ? {} : { symbolBinary: options.binary.trim() }),
          ...(options.debuginfodUrl === undefined || options.debuginfodUrl.trim() === "" ? {} : { debuginfodUrl: options.debuginfodUrl.trim() }),
        });
      case "cpu.stat":
        return analyzer.cpu.stat(t, { durationMs: parseDurationMs(options.duration, 5000) });
      case "cpu.offcpu": {
        const durationMs = parseDurationMs(options.duration, 5000);
        const { resolveRuntimeProvider } = await import("../../../perf/index.js");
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
        return analyzer.native.c2c(t, { durationMs: parseDurationMs(options.duration, 5000) });
      case "cpu.async": {
        const event = options.event === "wall" || options.event === "alloc" || options.event === "lock"
          ? options.event
          : "cpu";
        return analyzer.jvm.asyncCpu(t, { event, durationMs: parseDurationMs(options.duration, 5000) });
      }
      case "mem.heap":
        return analyzer.heap.inspect(t);
      case "mem.histo":
        return analyzer.heap.histogram(t, {
          live: options.live,
          top: options.top === undefined ? undefined : toInt(options.top, 20),
        });
      case "mem.dump":
        return analyzer.heap.dump(t, options.file === undefined ? {} : { file: options.file });
      case "mem.diff":
        return analyzer.compose.heapDiff(t, {
          intervalMs: options.interval === undefined ? 10000 : toInt(options.interval, 10000),
          top: options.top === undefined ? 20 : toInt(options.top, 20),
        });
      case "mem.profile":
        return analyzer.compose.memoryProfile(t, {
          durationMs: parseDurationMs(options.duration, 10000),
          ...(options.command === undefined ? {} : { command: options.command }),
        });
      case "thread.dump":
        return analyzer.threads.dump(t, { onlyDeadlocks: options.onlyDeadlocks });
      case "thread.hang":
        return analyzer.compose.hang(t, {
          samples: options.samples === undefined ? 3 : toInt(options.samples, 3),
          intervalMs: options.interval === undefined ? 3000 : toInt(options.interval, 3000),
        });
      case "thread.lock": {
        const allowed = ["auto", "jstack", "async-profiler", "perf-lock", "helgrind", "drd"] as const;
        const tool = allowed.includes(options.tool as never)
          ? (options.tool as (typeof allowed)[number])
          : "auto";
        return analyzer.compose.lock(t, {
          durationMs: parseDurationMs(options.duration, 5000),
          tool,
          ...(options.command === undefined ? {} : { command: options.command }),
        });
      }
      case "gc.sample":
        return analyzer.compose.gcAnalysis(t, {
          durationMs: parseDurationMs(options.duration, 10000),
          intervalMs: options.interval === undefined ? 1000 : toInt(options.interval, 1000),
          ...(options.log === undefined ? {} : { traceGcLog: options.log }),
        });
      case "gc.jfr":
        return analyzer.compose.jfrAnalysis(t, {
          durationMs: parseDurationMs(options.duration, 15000),
          ...(options.settings === undefined ? {} : { settings: options.settings }),
          ...(options.jmxUser === undefined ? {} : { jmxUser: options.jmxUser }),
          ...(options.jmxPassword === undefined ? {} : { jmxPassword: options.jmxPassword }),
        });
      case "trace.run":
        return analyzer.compose.traceAnalysis(t, {
          durationMs: parseDurationMs(options.duration, 5000),
          ...(options.file === undefined ? {} : { file: options.file }),
        });
      case "io.profile":
        return analyzer.compose.ioProfile(t, {
          durationMs: parseDurationMs(options.duration, 5000),
          top: options.top === undefined ? 20 : toInt(options.top, 20),
        });
      case "syscall.summary":
        return analyzer.syscall.summary(t, { durationMs: parseDurationMs(options.duration, 5000) });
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
          cpuDurationMs: parseDurationMs(options.duration, 5000),
          ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
          format: perfCommandState.format === "md" ? "markdown" : "json",
        });
      case "baseline": {
        const capture = options.capture === "cpu" || options.capture === "memory" || options.capture === "gc" || options.capture === "system"
          ? options.capture
          : "full";
        return analyzer.compose.baseline(t, {
          capture,
          ...(options.baselineFile === undefined ? {} : { baselineFile: options.baselineFile }),
          ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
        });
      }
      case "go.bench": {
        const packages = options.command === undefined || options.command.length === 0
          ? ["./..."]
          : options.command;
        const profiles = (options.profiles ?? "cpu").split(",").map((entry) => entry.trim()) as Array<"cpu" | "mem" | "block" | "mutex">;
        return analyzer.goTrace.bench(packages, {
          ...(options.benchTime === undefined ? {} : { benchTime: options.benchTime }),
          profiles,
        });
      }
      case "rust.bench":
        return analyzer.rust.bench(options.dir ?? process.cwd());
      case "go.cpu":
        return analyzer.go.cpu(t, { durationMs: parseDurationMs(options.duration, 5000) });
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
          durationMs: parseDurationMs(options.duration, 5000),
          ...(options.file === undefined ? {} : { file: options.file }),
        });
      case "python.dump":
        return analyzer.python.dump(t);
      case "python.record":
        return analyzer.python.record(t, { durationMs: parseDurationMs(options.duration, 8000) });
      case "python.instrument":
        return analyzer.python.pyinstrument(requireWrappedCommand(capability.name, options));
      case "python.scalene":
        return analyzer.python.scalene(requireWrappedCommand(capability.name, options));
      case "python.line":
        return analyzer.python.lineProfile(requireWrappedCommand(capability.name, options));
      case "node.cpu":
        return analyzer.node.cdpCpuProfile(t, { durationMs: parseDurationMs(options.duration, 8000) });
      case "node.heap":
        return analyzer.node.cdpHeapSnapshot(t);
      case "node.gc": {
        if (options.log === undefined) {
          throw new PerfError(
            PerfErrorCode.InvalidInput,
            "Capability 'node.gc' requires --log <path>",
            ["Pass a Node --trace-gc log file with --log."],
          );
        }
        return analyzer.node.parseGcLog(options.log);
      }
      case "node.report":
        return analyzer.nodeDiagnostics.report(t);
      case "node.loop":
        return analyzer.nodeDiagnostics.eventLoopDelay(t, { durationMs: parseDurationMs(options.duration, 5000) });
      case "node.snapshot":
        return analyzer.nodeDiagnostics.heapSnapshot(t);
      case "rust.cpu":
        return analyzer.rust.cpu(t, { durationMs: parseDurationMs(options.duration, 5000) });
      case "rust.heap":
        return analyzer.rust.heap(t);
      case "rust.flame":
        return analyzer.rust.flamegraph(t.pid, options.out === undefined ? {} : { outputFile: options.out });
      case "dotnet.cpu":
        return analyzer.dotnet.cpu(t, { durationMs: parseDurationMs(options.duration, 5000) });
      case "dotnet.heap":
        return analyzer.dotnet.heap(t);
      case "dotnet.gc":
        return analyzer.dotnet.gc(t, { durationMs: parseDurationMs(options.duration, 5000) });
      case "dotnet.threads":
        return analyzer.dotnet.threads(t);
      case "dotnet.counters":
        return analyzer.dotnet.counters(t, { durationMs: parseDurationMs(options.duration, 5000) });
      case "dotnet.dump":
        return analyzer.dotnet.dump(t, options.outputFile === undefined ? {} : { outputFile: options.outputFile });
      case "ruby.cpu":
        return analyzer.ruby.cpu(t, { durationMs: parseDurationMs(options.duration, 8000) });
      case "ruby.dump":
        return analyzer.ruby.dump(t);
      case "ruby.memory":
        return analyzer.ruby.memory(requireWrappedCommand(capability.name, options));
      case "ruby.instrument": {
        const tool = options.tool === "ruby-prof" || options.tool === "memory_profiler"
          ? options.tool
          : "stackprof";
        const mode = options.mode === "wall" || options.mode === "object" ? options.mode : "cpu";
        return analyzer.ruby.instrument(requireWrappedCommand(capability.name, options), {
          tool,
          mode,
          ...(options.out === undefined ? {} : { outputFile: options.out }),
        });
      }
      case "php.cpu":
        return analyzer.php.cpu(t, {
          durationMs: parseDurationMs(options.duration, 5000),
          ...(options.command === undefined ? {} : { command: options.command }),
        });
      case "php.dump":
        return analyzer.php.dump(t);
      case "php.memory":
        return analyzer.php.memory(requireWrappedCommand(capability.name, options), {
          ...(options.out === undefined ? {} : { outputDir: options.out }),
        });
      case "php.xdebug":
        return analyzer.php.xdebug(requireWrappedCommand(capability.name, options));
      case "native.cachegrind":
        return analyzer.native.cachegrind(requireWrappedCommand(capability.name, options));
      case "native.helgrind":
        return analyzer.native.helgrind(requireWrappedCommand(capability.name, options));
      case "native.symbols":
        return analyzer.native.symbolQuality(t);
      case "native.gdbstack":
        return analyzer.native.gdbStack(t);
      case "flame.render": {
        if (options.folded === undefined) {
          throw new PerfError(
            PerfErrorCode.InvalidInput,
            "Capability 'flame.render' requires --folded <path>",
            ["Pass a folded-stacks file with --folded."],
          );
        }
        const { readFile } = await import("node:fs/promises");
        const { renderFlamegraphSvg } = await import("../../../perf/output/visualize.js");
        const content = await readFile(options.folded, "utf8");
        return renderFlamegraphSvg(content, options.out === undefined ? {} : { outFile: options.out });
      }
      case "speedscope.convert": {
        if (options.folded === undefined) {
          throw new PerfError(
            PerfErrorCode.InvalidInput,
            "Capability 'speedscope.convert' requires --folded <path>",
            ["Pass a folded-stacks file with --folded."],
          );
        }
        const { readFile } = await import("node:fs/promises");
        const { saveSpeedscope } = await import("../../../perf/output/visualize.js");
        const content = await readFile(options.folded, "utf8");
        return saveSpeedscope(content, options.out === undefined ? {} : { outFile: options.out });
      }
      case "push.continuous": {
        const { readFile } = await import("node:fs/promises");
        const { pushFoldedStacks, pushPyroscope } = await import("../../../perf/continuous.js");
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
            "Capability 'push.continuous' with --folded requires --url or --server",
            ["Provide --url for folded text or --server for Pyroscope / Alloy."],
          );
        }
        if (options.pprof !== undefined) {
          if (options.server === undefined) {
            throw new PerfError(
              PerfErrorCode.InvalidInput,
              "Capability 'push.continuous' with --pprof requires --server",
              ["Provide --server for Pyroscope / Alloy."],
            );
          }
          return pushPyroscope({ pprofFile: options.pprof }, {
            serverAddress: options.server,
            appName: options.app ?? "cpu",
          });
        }
        throw new PerfError(
          PerfErrorCode.InvalidInput,
          "Capability 'push.continuous' requires --folded or --pprof",
          ["Provide an input file with --folded or --pprof."],
        );
      }
      default:
        throw new PerfError(
          PerfErrorCode.NotImplemented,
          `Capability '${capability.name}' has no dispatcher`,
          ["Run `dap perf list` to see all capabilities."],
        );
    }
  };

  targetFlags(
    perf
      .command("run")
      .description("Run a canonical capability, e.g. `dap perf run cpu.profile --pid 3421`")
      .argument("<capability>", "Capability name from `dap perf list`")
      .option("--interval <ms>", "Sampling interval")
      .option("--top <n>", "Number of rows to keep")
      .option("--live", "Trigger a full GC before a histogram (destructive)")
      .option("--file <path>", "Input or output file")
      .option("--log <path>", "Existing GC log")
      .option("--settings <profile>", "JFR settings")
      .option("--event <event>", "async-profiler event: cpu, wall, alloc or lock")
      .option("--cmd <command>", "jattach command")
      .option("--only-deadlocks", "Only report deadlocks")
      .option("--samples <n>", "Number of stack dumps")
      .option("--tool <tool>", "Tool selector")
      .option("--mode <mode>", "Profiler mode: cpu, wall or object")
      .option("--command <command...>", "Command to wrap for launch-style capabilities")
      .option("--capture <scope>", "Baseline capture scope")
      .option("--baseline-file <path>", "Existing baseline file")
      .option("--out <path>", "Output file")
      .option("--dir <path>", "Project directory")
      .option("--bench-time <time>", "Benchmark time")
      .option("--profiles <list>", "Benchmark profiles")
      .option("--folded <path>", "Folded-stacks input file")
      .option("--pprof <path>", "Raw pprof input file")
      .option("--url <url>", "Ingest URL for folded text")
      .option("--server <address>", "Pyroscope / Alloy collector address")
      .option("--app <name>", "Application name")
      .option("--symbolize", "Post-process folded stacks with the native symbolization pipeline")
      .option("--binary <path>", "Explicit unstripped binary for symbolization")
      .option("--debuginfod-url <url>", "debuginfod server URL for system-library symbols"),
  ).action(async (capabilityName: string, options: PerfTargetOptions) => {
    const {
      PerfError,
      PerfErrorCode,
      confirmDestructive,
      getPerfCapability,
      handleFailure,
      outputModeOf,
      perfCommandState,
      renderResultMarkdown,
      suggestPerfCapabilities,
      wrapPerfResult,
      writeOutputFile,
    } = await loadShared();
    const outputMode = outputModeOf(options, context);
    try {
      const capability = getPerfCapability(capabilityName);
      if (capability === undefined) {
        throw new PerfError(
          PerfErrorCode.InvalidInput,
          `Unknown capability '${capabilityName}'`,
          [
            ...suggestPerfCapabilities(capabilityName).map((name) => `Did you mean '${name}'?`),
            "Run `dap perf list` to see all capabilities.",
          ],
        );
      }
      if (capability.destructive === true || (capability.name === "mem.histo" && options.live === true)) {
        confirmDestructive(options, capability.name, outputMode);
      }
      const result = await runCapability(capability, options);
      const content = perfCommandState.format === "md"
        ? renderResultMarkdown(capability.name, result)
        : `${JSON.stringify(perfCommandState.envelope ? wrapPerfResult(capability.name, result) : result, null, 2)}\n`;
      process.stdout.write(content);
      await writeOutputFile(options.outputFile, content);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });
}
