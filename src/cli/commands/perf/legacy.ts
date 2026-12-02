import type { PerfCommandContext } from "./shared.js";
import { confirmDestructive, createAnalyzer, createPerfAnalyzer, emitResult, handleFailure, outputModeOf, resolveTarget, targetFlags, toInt, writeError, writeSuccess } from "./shared.js";
import type { Command, PerfTargetOptions } from "./shared.js";

export function registerLegacyCommands(perf: Command, context: PerfCommandContext): void {
  // Legacy flat commands are now covered by `dap perf run`. They stay opt-in
  // via DEBUGGER_PERF_LEGACY=1 so help output stays focused on the canonical
  // capability entry points.
  const legacyEnabled = process.env["DEBUGGER_PERF_LEGACY"] === "1";
  if (legacyEnabled) {
    targetFlags(
      perf.command("heap").description("JVM heap summary plus histogram top (jmap)"),
  ).action(async (options: PerfTargetOptions) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.heap.inspect(target);
      emitResult("heap", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("histo").description("JVM object histogram (jmap -histo)").option("--live", "Trigger a full GC first").option("--top <n>", "Top rows"),
  ).action(async (options: PerfTargetOptions & { live?: boolean; top?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      if (options.live === true) {
        confirmDestructive(options, "jmap", outputMode);
      }
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.heap.histogram(target, {
        live: options.live,
        top: options.top === undefined ? undefined : toInt(options.top, 20),
      });
      emitResult("histogram", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("dump").description("JVM heap dump (jmap -dump, destructive)").option("--file <path>", "Heap dump destination"),
  ).action(async (options: PerfTargetOptions & { file?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      confirmDestructive(options, "dump", outputMode);
      const analyzer = createAnalyzer({ ...options, allowDestructive: true }, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.heap.dump(target, options.file === undefined ? {} : { file: options.file });
      writeSuccess(`Heap dumped to ${result.file} (${result.sizeBytes} bytes)`, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("threads").description("JVM thread dump (jstack)").option("--only-deadlocks", "Only report deadlocks"),
  ).action(async (options: PerfTargetOptions & { onlyDeadlocks?: boolean }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.threads.dump(target, { onlyDeadlocks: options.onlyDeadlocks });
      emitResult("threads", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("cpu").description("On-CPU sampling profile (perf / async-profiler / pprof / py-spy / CDP)")
      .option("--symbolize", "Post-process folded stacks with the native symbolization pipeline")
      .option("--binary <path>", "Explicit unstripped binary for symbolization")
      .option("--debuginfod-url <url>", "debuginfod server URL for system-library symbols"),
  ).action(async (options: PerfTargetOptions) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const symbolize = (options as { symbolize?: boolean }).symbolize === true;
      const binaryOpt = (options as { binary?: string }).binary;
      const debuginfodOpt = (options as { debuginfodUrl?: string }).debuginfodUrl
        ?? (options as Record<string, unknown>)["debuginfod-url"] as string | undefined;
      const result = await analyzer.compose.cpuProfile(target, {
        durationMs: options.duration === undefined ? 8000 : toInt(options.duration, 8000),
        ...(symbolize ? { symbolize: true as const } : {}),
        ...(typeof binaryOpt === "string" && binaryOpt.trim() !== "" ? { symbolBinary: binaryOpt.trim() } : {}),
        ...(typeof debuginfodOpt === "string" && debuginfodOpt.trim() !== "" ? { debuginfodUrl: debuginfodOpt.trim() } : {}),
      });
      if (options.outputFile !== undefined) {
        const saved = await analyzer.report.save(result, {
          name: options.outputFile,
          format: options.format === "markdown" ? "markdown" : "json",
        });
        writeSuccess(`CPU profile saved to ${saved.file}`, outputMode);
      }
      emitResult("cpu", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("cpu-stat").description("perf stat event counters"),
  ).action(async (options: PerfTargetOptions) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.cpu.stat(target, {
        durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
      });
      emitResult("stat", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("off-cpu").description("Off-CPU / wall sampling (async-profiler wall / perf off-cpu / fgprof)"),
  ).action(async (options: PerfTargetOptions) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const durationMs = options.duration === undefined ? 5000 : toInt(options.duration, 5000);
      const { resolveRuntimeProvider } = await import("../../../perf/index.js");
      const provider = resolveRuntimeProvider(target.runtime);
      if (provider?.offCpu !== undefined) {
        const provided = await provider.offCpu(
          target,
          { durationMs },
          { config: analyzer.config },
        );
        if (provided !== null) {
          emitResult("off-cpu", provided, outputMode);
          return;
        }
      }
      if (target.runtime === "jvm") {
        const result = await analyzer.jvm.wall(target, {
          durationMs,
        });
        emitResult("off-cpu", result, outputMode);
        return;
      }
      if (target.runtime === "go") {
        const result = await analyzer.goTrace.fgprof(target, {
          durationMs,
        });
        emitResult("off-cpu", result, outputMode);
        return;
      }
      const result = await analyzer.native.offCpu(target, {
        durationMs,
      });
      emitResult("off-cpu", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("trace").description("Execution traces (Go runtime/trace, JFR)").option("--file <path>", "Existing trace file"),
  ).action(async (options: PerfTargetOptions & { file?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.compose.traceAnalysis(target, {
        durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
        ...(options.file === undefined ? {} : { file: options.file }),
      });
      emitResult("trace", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("memory").description("Cross-language memory profile").option("--command <command...>", "Launch command for native massif capture"),
  ).action(async (options: PerfTargetOptions & { command?: string[] }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.compose.memoryProfile(target, {
        durationMs: options.duration === undefined ? 10000 : toInt(options.duration, 10000),
        ...(options.command === undefined ? {} : { command: options.command }),
      });
      emitResult("memory", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("gc").description("GC / runtime analysis (jstat / --trace-gc / runtime/metrics)").option("--interval <ms>", "Sample interval").option("--log <path>", "Existing --trace-gc log"),
  ).action(async (options: PerfTargetOptions & { interval?: string; log?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.compose.gcAnalysis(target, {
        durationMs: options.duration === undefined ? 10000 : toInt(options.duration, 10000),
        intervalMs: options.interval === undefined ? 1000 : toInt(options.interval, 1000),
        ...(options.log === undefined ? {} : { traceGcLog: options.log }),
      });
      emitResult("gc", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("checkup").description("Full performance checkup with findings"),
  ).action(async (options: PerfTargetOptions) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.compose.checkup(target, {
        cpuDurationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
        ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
        format: options.format === "markdown" ? "markdown" : "json",
      });
      if (outputMode === "json" && options.outputFile === undefined) {
        emitResult("checkup", result, outputMode);
      } else if (options.format === "markdown") {
        process.stdout.write(`${analyzer.report.toMarkdown(result)}\n`);
      } else if (options.outputFile === undefined) {
        emitResult("checkup", result, outputMode);
      } else {
        writeSuccess(`Checkup saved to ${options.outputFile}`, outputMode);
      }
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("diff").description("Heap growth / leak analysis between two samples").option("--interval <ms>", "Sample gap").option("--top <n>", "Top growth rows"),
  ).action(async (options: PerfTargetOptions & { interval?: string; top?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.compose.heapDiff(target, {
        intervalMs: options.interval === undefined ? 10000 : toInt(options.interval, 10000),
        top: options.top === undefined ? 20 : toInt(options.top, 20),
      });
      emitResult("diff", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  perf
    .command("cpu-diff")
    .description("CPU regression comparison between two profiles")
    .option("--baseline <path>", "Baseline profile JSON")
    .option("--current <path>", "Current profile JSON")
    .option("--top <n>", "Top changed entries")
    .option("--json", "Output in JSON format")
    .action(async (options: { baseline?: string; current?: string; top?: string; json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const { readFile } = await import("node:fs/promises");
        if (options.baseline === undefined || options.current === undefined) {
          writeError("cpu-diff requires --baseline and --current profile files", outputMode);
          process.exit(1);
        }
        const baseline = JSON.parse(await readFile(options.baseline, "utf8")) as import("../../../perf/types/index.js").CpuProfile;
        const current = JSON.parse(await readFile(options.current, "utf8")) as import("../../../perf/types/index.js").CpuProfile;
        const { cpuDiff } = await import("../../../perf/compose/cpu-diff.js");
        const result = cpuDiff(baseline, current, { top: options.top === undefined ? 20 : toInt(options.top, 20) });
        emitResult("cpu-diff", result, outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  targetFlags(
    perf.command("hang").description("Hang triage: deadlock / blocked / spinning").option("--samples <n>", "Dump count").option("--interval <ms>", "Sample gap"),
  ).action(async (options: PerfTargetOptions & { samples?: string; interval?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.compose.hang(target, {
        samples: options.samples === undefined ? 3 : toInt(options.samples, 3),
        intervalMs: options.interval === undefined ? 3000 : toInt(options.interval, 3000),
      });
      emitResult("hang", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("lock").description("Lock contention and race analysis").option("--tool <tool>", "Tool: auto|jstack|async-profiler|perf-lock|helgrind|drd").option("--command <command...>", "Wrapped launch command for helgrind/drd"),
  ).action(async (options: PerfTargetOptions & { tool?: string; command?: string[] }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const allowed = ["auto", "jstack", "async-profiler", "perf-lock", "helgrind", "drd"] as const;
      const tool = allowed.includes(options.tool as never) ? (options.tool as (typeof allowed)[number]) : "auto";
      const result = await analyzer.compose.lock(target, {
        durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
        tool,
        ...(options.command === undefined ? {} : { command: options.command }),
      });
      emitResult("lock", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("io").description("IO profile: /proc/<pid>/io plus strace breakdown").option("--top <n>", "Top syscalls"),
  ).action(async (options: PerfTargetOptions & { top?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.compose.ioProfile(target, {
        durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
        top: options.top === undefined ? 20 : toInt(options.top, 20),
      });
      emitResult("io", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("system").description("System and container snapshot (CPU / RSS / PSS / cgroup)"),
  ).action(async (options: PerfTargetOptions) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const [processSnapshot, systemSnapshot, cgroup] = await Promise.all([
        analyzer.system.snapshot(target),
        analyzer.system.system(),
        analyzer.system.cgroup(target),
      ]);
      emitResult("system", { process: processSnapshot, system: systemSnapshot, cgroup }, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("baseline").description("Capture or diff a performance baseline").option("--capture <scope>", "Scope: full|cpu|memory|gc|system").option("--baseline-file <path>", "Existing baseline file"),
  ).action(async (options: PerfTargetOptions & { capture?: string; baselineFile?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const capture = options.capture === "cpu" || options.capture === "memory" || options.capture === "gc" || options.capture === "system" ? options.capture : "full";
      const result = await analyzer.compose.baseline(target, {
        capture,
        ...(options.baselineFile === undefined ? {} : { baselineFile: options.baselineFile }),
        ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      });
      emitResult("baseline", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("jfr").description("JFR flight recording (JVM; --jmx streams remotely without Attach)").option("--settings <profile>", "JFR settings: profile|default"),
  ).action(async (options: PerfTargetOptions & { settings?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const result = await analyzer.compose.jfrAnalysis(target, {
        durationMs: options.duration === undefined ? 15000 : toInt(options.duration, 15000),
        ...(options.settings === undefined ? {} : { settings: options.settings }),
        ...(options.jmxUser === undefined ? {} : { jmxUser: options.jmxUser }),
        ...(options.jmxPassword === undefined ? {} : { jmxPassword: options.jmxPassword }),
      });
      if (options.outputFile !== undefined) {
        await analyzer.report.save(result, {
          name: options.outputFile,
          format: options.format === "markdown" ? "markdown" : "json",
        });
      }
      emitResult("jfr", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf.command("async-cpu").description("async-profiler sampling (JVM)").option("--event <event>", "Event: cpu|wall|alloc|lock"),
  ).action(async (options: PerfTargetOptions & { event?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const event = options.event === "wall" || options.event === "alloc" || options.event === "lock" ? options.event : "cpu";
      const result = await analyzer.jvm.asyncCpu(target, {
        event,
        durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
      });
      emitResult("async-cpu", result, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(perf.command("jinfo").description("JVM flags (jinfo)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("jinfo", await analyzer.jvm.jinfo(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("nmt").description("JVM native memory tracking (jcmd VM.native_memory)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("nmt", await analyzer.jvm.nativeMemory(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("go-cpu").description("Go CPU profile (pprof)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "go-cpu",
          await analyzer.go.cpu(target, { durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000) }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("go-goroutine").description("Go goroutine dump")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("go-goroutine", await analyzer.go.goroutine(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("go-heap").description("Go heap profile (pprof)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("go-heap", await analyzer.go.heap(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(
    perf.command("go-trace").description("Go execution trace (runtime/trace)").option("--file <path>", "Existing trace file"),
  ).action(async (options: PerfTargetOptions & { file?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      emitResult(
        "go-trace",
        await analyzer.compose.traceAnalysis(target, {
          durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
          ...(options.file === undefined ? {} : { file: options.file }),
        }),
        outputMode,
      );
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(perf.command("py-dump").description("Python stack dump (py-spy)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("py-dump", await analyzer.python.dump(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("py-record").description("Python CPU record (py-spy)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "py-record",
          await analyzer.python.record(target, { durationMs: options.duration === undefined ? 8000 : toInt(options.duration, 8000) }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  perf
    .command("py-instrument")
    .description("Python low-overhead sampling (pyinstrument, wraps a command)")
    .argument("<command...>", "Command to wrap")
    .option("--json", "Output in JSON format")
    .action(async (command: string[], options: { json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const analyzer = createPerfAnalyzer();
        emitResult("py-instrument", await analyzer.python.pyinstrument(command), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  perf
    .command("py-scalene")
    .description("Python CPU+memory sampling (scalene, wraps a command)")
    .argument("<command...>", "Command to wrap")
    .option("--json", "Output in JSON format")
    .action(async (command: string[], options: { json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const analyzer = createPerfAnalyzer();
        emitResult("py-scalene", await analyzer.python.scalene(command), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  targetFlags(perf.command("node-cpu").description("Node CPU sampling (CDP Profiler)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "node-cpu",
          await analyzer.node.cdpCpuProfile(target, { durationMs: options.duration === undefined ? 8000 : toInt(options.duration, 8000) }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("node-heap").description("Node heap snapshot (CDP HeapProfiler)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("node-heap", await analyzer.node.cdpHeapSnapshot(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  perf
    .command("node-gc")
    .description("Parse a Node --trace-gc log")
    .option("--log <path>", "GC log file")
    .option("--json", "Output in JSON format")
    .action(async (options: { log?: string; json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        if (options.log === undefined) {
          writeError("node-gc requires --log <path>", outputMode);
          process.exit(1);
        }
        const analyzer = createPerfAnalyzer();
        emitResult("node-gc", await analyzer.node.parseGcLog(options.log), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  targetFlags(perf.command("node-report").description("Node diagnostic report")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("node-report", await analyzer.nodeDiagnostics.report(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("node-loop").description("Node event-loop delay (perf_hooks over CDP)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "node-loop",
          await analyzer.nodeDiagnostics.eventLoopDelay(target, { durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000) }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("node-snapshot").description("Node heap snapshot via signal")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("node-snapshot", await analyzer.nodeDiagnostics.heapSnapshot(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("syscalls").description("System-call summary (strace -c)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "syscalls",
          await analyzer.syscall.summary(target, { durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000) }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  perf
    .command("cachegrind")
    .description("Cache analysis (valgrind cachegrind, wraps a command)")
    .argument("<command...>", "Command to wrap")
    .option("--json", "Output in JSON format")
    .action(async (command: string[], options: { json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const analyzer = createPerfAnalyzer();
        emitResult("cachegrind", await analyzer.native.cachegrind(command), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  perf
    .command("helgrind")
    .description("Race and lock-order detection (valgrind helgrind, wraps a command)")
    .argument("<command...>", "Command to wrap")
    .option("--json", "Output in JSON format")
    .action(async (command: string[], options: { json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const analyzer = createPerfAnalyzer();
        emitResult("helgrind", await analyzer.native.helgrind(command), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  perf
    .command("exec")
    .description("Run a registered perf tool locally or over SSH")
    .option("--tool <name>", "Registered tool name (e.g. jps, jstat)")
    .option("--ssh <endpoint>", "SSH endpoint (ssh://user@host[:port]) for remote execution")
    .option("--timeout <ms>", "Command timeout in milliseconds")
    .option("--json", "Output in JSON format")
    .argument("[args...]", "Tool arguments (use -- to separate)")
    .action(async (args: string[], options: { tool?: string; ssh?: string; timeout?: string; json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        if (options.tool === undefined || options.tool.trim() === "") {
          writeError("perf exec requires --tool <name>", outputMode);
          process.exit(1);
        }
        const timeout = options.timeout === undefined ? 30000 : toInt(options.timeout, 30000);
        if (options.ssh !== undefined) {
          const { SshCommandRunner, parseSshEndpoint } = await import("../../../perf/runners/ssh-runner.js");
          const runner = new SshCommandRunner(parseSshEndpoint(options.ssh));
          emitResult("exec", await runner.run(options.tool, args, { timeout }), outputMode);
          return;
        }
        const { getPerfTool } = await import("../../../perf/registry.js");
        const tool = getPerfTool(options.tool);
        if (tool === undefined) {
          writeError("Unknown perf tool '" + options.tool + "'", outputMode);
          process.exit(3);
        }
        emitResult("exec", await tool.run({ args, timeout }), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  perf
    .command("flame")
    .description("Render folded stacks to an SVG flame graph (inferno / flamegraph.pl)")
    .option("--folded <path>", "Folded-stacks input file")
    .option("--out <path>", "SVG output file")
    .option("--json", "Output in JSON format")
    .action(async (options: { folded?: string; out?: string; json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        if (options.folded === undefined) {
          writeError("perf flame requires --folded <path>", outputMode);
          process.exit(1);
        }
        const { readFile } = await import("node:fs/promises");
        const { renderFlamegraphSvg } = await import("../../../perf/output/visualize.js");
        const content = await readFile(options.folded, "utf8");
        emitResult("flame", await renderFlamegraphSvg(content, options.out === undefined ? {} : { outFile: options.out }), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  perf
    .command("speedscope")
    .description("Convert folded stacks to speedscope JSON")
    .option("--folded <path>", "Folded-stacks input file")
    .option("--out <path>", "speedscope JSON output file")
    .option("--json", "Output in JSON format")
    .action(async (options: { folded?: string; out?: string; json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        if (options.folded === undefined) {
          writeError("perf speedscope requires --folded <path>", outputMode);
          process.exit(1);
        }
        const { readFile } = await import("node:fs/promises");
        const { saveSpeedscope } = await import("../../../perf/output/visualize.js");
        const content = await readFile(options.folded, "utf8");
        emitResult("speedscope", await saveSpeedscope(content, options.out === undefined ? {} : { outFile: options.out }), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  perf
    .command("go-bench")
    .description("Go benchmark profiles (go test -bench with profile flags)")
    .argument("<package>", "Go package pattern (e.g. ./...)")
    .option("--bench-time <duration>", "Benchmark time (e.g. 10s)")
    .option("--profiles <list>", "Comma list: cpu,mem,block,mutex", "cpu")
    .option("--json", "Output in JSON format")
    .action(async (pkg: string, options: { benchTime?: string; profiles?: string; json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const analyzer = createPerfAnalyzer();
        const profiles = (options.profiles ?? "cpu").split(",").map((entry) => entry.trim()) as Array<"cpu" | "mem" | "block" | "mutex">;
        emitResult("go-bench", await analyzer.goTrace.bench([pkg], {
          ...(options.benchTime === undefined ? {} : { benchTime: options.benchTime }),
          profiles,
        }), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  targetFlags(perf.command("jattach").description("Container-friendly JVM commands via jattach").option("--cmd <command>", "jattach command (default threaddump)", "threaddump")).action(
    async (options: PerfTargetOptions & { cmd?: string }) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("jattach", await analyzer.jvm.jattach(target, { command: options.cmd ?? "threaddump" }), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("c2c").description("False-sharing analysis (perf c2c)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("c2c", await analyzer.native.c2c(target, { durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000) }), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("gdb-stack").description("Live stack capture via gdb batch mode")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("gdb-stack", await analyzer.native.gdbStack(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  perf
    .command("py-line")
    .description("Python line-level hotspots (line_profiler, wraps a command)")
    .argument("<command...>", "Command to wrap")
    .option("--json", "Output in JSON format")
    .action(async (command: string[], options: { json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const analyzer = createPerfAnalyzer();
        emitResult("py-line", await analyzer.python.lineProfile(command), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  targetFlags(perf.command("symbol-quality").description("Symbol quality check for sampled profiles")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("symbol-quality", await analyzer.native.symbolQuality(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  perf
    .command("push")
    .description("Push folded stacks or pprof files to a continuous profiling collector")
    .option("--folded <path>", "Folded-stacks input file")
    .option("--pprof <path>", "Raw pprof file")
    .option("--url <url>", "Full ingest URL for folded text")
    .option("--server <address>", "Collector address for Pyroscope / Alloy")
    .option("--name <name>", "Profile name")
    .option("--app <name>", "Application name for Pyroscope / Alloy")
    .option("--json", "Output in JSON format")
    .action(async (options: { folded?: string; pprof?: string; url?: string; server?: string; name?: string; app?: string; json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const { readFile } = await import("node:fs/promises");
        const { pushFoldedStacks, pushPyroscope } = await import("../../../perf/continuous.js");
        if (options.folded !== undefined) {
          const content = await readFile(options.folded, "utf8");
          if (options.url !== undefined) {
            emitResult("push", await pushFoldedStacks(content, { url: options.url, name: options.name ?? "cpu" }), outputMode);
            return;
          }
          if (options.server !== undefined) {
            emitResult("push", await pushPyroscope(content, { serverAddress: options.server, appName: options.app ?? options.name ?? "cpu" }), outputMode);
            return;
          }
          writeError("perf push with --folded requires --url or --server", outputMode);
          process.exit(1);
        }
        if (options.pprof !== undefined) {
          if (options.server === undefined) {
            writeError("perf push with --pprof requires --server", outputMode);
            process.exit(1);
          }
          emitResult("push", await pushPyroscope({ pprofFile: options.pprof }, { serverAddress: options.server, appName: options.app ?? options.name ?? "cpu" }), outputMode);
          return;
        }
        writeError("perf push requires --folded or --pprof", outputMode);
        process.exit(1);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  // Language-specific commands

  targetFlags(perf.command("rust-cpu").description("Rust CPU profile (pprof-rs)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "rust-cpu",
          await analyzer.rust.cpu(target, {
            durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
          }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("rust-heap").description("Rust heap profile (pprof-rs)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("rust-heap", await analyzer.rust.heap(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(
    perf.command("rust-flame").description("Rust flame graph (cargo flamegraph)").option("--out <path>", "SVG output file"),
  ).action(async (options: PerfTargetOptions & { out?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      emitResult(
        "rust-flame",
        await analyzer.rust.flamegraph(target.pid, {
          ...(options.out === undefined ? {} : { outputFile: options.out }),
        }),
        outputMode,
      );
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  perf
    .command("rust-bench")
    .description("Rust benchmarks (cargo bench + criterion estimates)")
    .option("--dir <path>", "Cargo project directory")
    .option("--json", "Output in JSON format")
    .action(async (options: { dir?: string; json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const analyzer = createPerfAnalyzer();
        emitResult(
          "rust-bench",
          await analyzer.rust.bench(options.dir ?? process.cwd()),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  targetFlags(perf.command("dotnet-cpu").description("dotnet CPU profile (dotnet-trace speedscope)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "dotnet-cpu",
          await analyzer.dotnet.cpu(target, {
            durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
          }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("dotnet-heap").description("dotnet object histogram (dotnet-dump + SOS)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        confirmDestructive(options, "dotnet-dump", outputMode);
        const analyzer = createAnalyzer({ ...options, allowDestructive: true }, context);
        const target = await resolveTarget(options, context);
        emitResult("dotnet-heap", await analyzer.dotnet.heap(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("dotnet-gc").description("dotnet GC counters (dotnet-counters)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "dotnet-gc",
          await analyzer.dotnet.gc(target, {
            durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
          }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("dotnet-threads").description("dotnet thread dump (dotnet-dump + SOS)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        confirmDestructive(options, "dotnet-dump", outputMode);
        const analyzer = createAnalyzer({ ...options, allowDestructive: true }, context);
        const target = await resolveTarget(options, context);
        emitResult("dotnet-threads", await analyzer.dotnet.threads(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("dotnet-counters").description("dotnet runtime counters")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "dotnet-counters",
          await analyzer.dotnet.counters(target, {
            durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
          }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("dotnet-dump").description("dotnet process dump (destructive)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        confirmDestructive(options, "dotnet-dump", outputMode);
        const analyzer = createAnalyzer({ ...options, allowDestructive: true }, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "dotnet-dump",
          await analyzer.dotnet.dump(target, {
            ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
          }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("ruby-cpu").description("Ruby CPU profile (rbspy)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult(
          "ruby-cpu",
          await analyzer.ruby.cpu(target, {
            durationMs: options.duration === undefined ? 8000 : toInt(options.duration, 8000),
          }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  targetFlags(perf.command("ruby-dump").description("Ruby stack dump (rbspy)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("ruby-dump", await analyzer.ruby.dump(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  perf
    .command("ruby-memory")
    .description("Ruby memory report (memory_profiler, wraps a command)")
    .argument("<command...>", "Command to wrap")
    .option("--json", "Output in JSON format")
    .action(async (command: string[], options: { json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const analyzer = createPerfAnalyzer();
        emitResult("ruby-memory", await analyzer.ruby.memory(command), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  perf
    .command("ruby-instrument")
    .description("Ruby launch-wrapped profilers (stackprof / ruby-prof / memory_profiler)")
    .argument("<command...>", "Command to wrap")
    .option("--tool <tool>", "Tool: stackprof, ruby-prof or memory_profiler", "stackprof")
    .option("--mode <mode>", "stackprof mode: cpu, wall or object")
    .option("--out <path>", "Profile output file")
    .option("--json", "Output in JSON format")
    .action(
      async (
        command: string[],
        options: { tool?: string; mode?: string; out?: string; json?: boolean },
      ) => {
        const outputMode = options.json === true ? "json" : context.getOutputMode();
        try {
          const analyzer = createPerfAnalyzer();
          const tool =
            options.tool === "ruby-prof" || options.tool === "memory_profiler"
              ? options.tool
              : "stackprof";
          const mode =
            options.mode === "wall" || options.mode === "object" ? options.mode : "cpu";
          emitResult(
            "ruby-instrument",
            await analyzer.ruby.instrument(command, {
              tool,
              mode,
              ...(options.out === undefined ? {} : { outputFile: options.out }),
            }),
            outputMode,
          );
        } catch (error) {
          handleFailure(error, outputMode);
        }
      },
    );

  targetFlags(
    perf
      .command("php-cpu")
      .description("PHP CPU profile (phpspy, Xdebug fallback)")
      .option("--command <command...>", "PHP command for the Xdebug fallback"),
  ).action(async (options: PerfTargetOptions & { command?: string[] }) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      emitResult(
        "php-cpu",
        await analyzer.php.cpu(target, {
          durationMs: options.duration === undefined ? 5000 : toInt(options.duration, 5000),
          ...(options.command === undefined ? {} : { command: options.command }),
        }),
        outputMode,
      );
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(perf.command("php-dump").description("PHP stack snapshot (phpspy)")).action(
    async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const analyzer = createAnalyzer(options, context);
        const target = await resolveTarget(options, context);
        emitResult("php-dump", await analyzer.php.dump(target), outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    },
  );

  perf
    .command("php-memory")
    .description("PHP memory profile (php-spx, wraps a command)")
    .argument("<command...>", "Command to wrap")
    .option("--out <dir>", "SPX data directory")
    .option("--json", "Output in JSON format")
    .action(async (command: string[], options: { out?: string; json?: boolean }) => {
      const outputMode = options.json === true ? "json" : context.getOutputMode();
      try {
        const analyzer = createPerfAnalyzer();
        emitResult(
          "php-memory",
          await analyzer.php.memory(command, {
            ...(options.out === undefined ? {} : { outputDir: options.out }),
          }),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  targetFlags(
    perf
      .command("php-xdebug")
      .description("PHP Xdebug profiler (cachegrind, high overhead)")
      .argument("<command...>", "PHP command to profile"),
  ).action(async (command: string[], options: PerfTargetOptions) => {
    const outputMode = outputModeOf(options, context);
    try {
      confirmDestructive(options, "xdebug", outputMode);
      const analyzer = createAnalyzer({ ...options, allowDestructive: true }, context);
      emitResult(
        "php-xdebug",
        await analyzer.php.xdebug(command),
        outputMode,
      );
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });
  }
}
