import type { Command, PerfCommandContext, PerfTarget, PerfTargetOptions } from "./shared.js";
import { assertPerfEnum } from "./options.js";
import { targetFlags } from "./meta.js";

type Shared = typeof import("./shared.js");

/** Perf-domain helpers load on first execution, not at registration time. */
const loadShared = (): Promise<Shared> => import("./shared.js");

export function registerDiagnosisCommands(perf: Command, context: PerfCommandContext): void {
  // ─── Diagnosis, watch, history and delivery ─────────────────────────────


  targetFlags(
    perf
      .command("diagnose")
      .description("One-shot triage: cpu, memory, gc, hang, io or startup")
      .option("--scenario <scenario>", "auto, cpu-high, memory-leak, gc-pause, hang, io-slow or startup")
      .option("--save", "Store the run for later comparison")
      .option("--tag <tag>", "Tag for a stored run"),
  ).action(async (options: PerfTargetOptions & { save?: boolean; tag?: string }) => {
    const {
      createAnalyzer,
      handleFailure,
      outputModeOf,
      parseDurationMs,
      perfCommandState,
      renderResultMarkdown,
      resolveTarget,
      runDiagnose,
      storeFor,
      wrapPerfResult,
      writeOutputFile,
    } = await loadShared();
    const outputMode = outputModeOf(options, context);
    try {
      assertPerfEnum("--scenario", options.scenario, [
        "auto",
        "cpu-high",
        "memory-leak",
        "gc-pause",
        "hang",
        "io-slow",
        "startup",
      ]);
      const analyzer = createAnalyzer(options, context);
      const target = await resolveTarget(options, context);
      const report = await runDiagnose(target, {
        ...(options.scenario === undefined ? {} : { scenario: options.scenario }),
        ...(options.duration === undefined ? {} : { durationMs: parseDurationMs(options.duration, 3000) }),
        config: analyzer.config,
      });
      if (options.save === true) {
        await storeFor().save({
          report,
          target,
          scenario: report.scenario,
          tags: options.tag === undefined ? [] : [options.tag],
          verdict: report.verdict,
        });
      }
      const json = outputMode === "json" || perfCommandState.format === "json";
      const payload = perfCommandState.envelope ? wrapPerfResult("diagnose", report) : report;
      const content = json
        ? `${JSON.stringify(payload, null, 2)}\n`
        : renderResultMarkdown("diagnose", payload);
      process.stdout.write(content);
      await writeOutputFile(options.outputFile, content);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  targetFlags(
    perf
      .command("watch")
      .description("Continuous sampling with optional alerts")
      .option("--signals <list>", "Comma list: cpu,rss,pss,threads,gc,ioRead,ioWrite", "cpu,rss,threads")
      .option("--interval <ms>", "Sample interval", "1000")
      .option("--alert <expression...>", "Alert expression such as rss>2GB")
      .option("--json-lines", "Emit one JSON object per sample")
      .option("--tui", "Show an interactive multi-signal timeline (TTY only, auto-fallback otherwise)")
      .option("--record", "Store the watch result")
      .option("--tag <tag>", "Tag for a stored run")
      .option("--fail-on-alert", "Exit with code 6 when an alert fires"),
  ).action(async (
    options: PerfTargetOptions & {
      signals?: string;
      jsonLines?: boolean;
      tui?: boolean;
      record?: boolean;
      tag?: string;
      alert?: string[];
      failOnAlert?: boolean;
    },
  ) => {
    const {
      DaemonCommandRunner,
      PerfError,
      PerfErrorCode,
      buildWatchTuiLines,
      checkWatchPointAlerts,
      decideWatchPresentation,
      ensurePerfConfig,
      formatWatchTargetLabel,
      handleFailure,
      hasTargetFlag,
      normalizeWatchSignals,
      outputModeOf,
      parseDurationMs,
      resolveTarget,
      runWatch,
      runtimeOf,
      storeFor,
      toInt,
      watchPointValue,
      watchTuiFallbackHint,
    } = await loadShared();
    const outputMode = outputModeOf(options, context);
    const controller = new AbortController();
    const onSigint = (): void => controller.abort();
    process.on("SIGINT", onSigint);
    try {
      const daemonClient = context.isDaemonMode() ? context.getDaemonClient() : null;
      const useDaemon = daemonClient !== null;
      let target: PerfTarget;
      let executor: import("../../../perf/observe/watch.js").PerfWatchExecutor | undefined;
      if (useDaemon && daemonClient !== null) {
        if (options.session === undefined && (options.pid !== undefined || options.port !== undefined || options.name !== undefined)) {
          const runtime = runtimeOf(options.runtime) ?? "unknown";
          if (options.pid !== undefined) {
            const pid = toInt(options.pid, -1);
            if (!Number.isInteger(pid) || pid <= 0) {
              throw new PerfError(
                PerfErrorCode.InvalidTarget,
                `Invalid PID: '${options.pid ?? ""}'`,
                ["Provide a positive integer PID valid on the daemon host."],
              );
            }
            target = { pid, runtime, source: "pid" };
          } else if (options.port !== undefined) {
            const port = toInt(options.port, -1);
            if (!Number.isInteger(port) || port <= 0) {
              throw new PerfError(
                PerfErrorCode.InvalidTarget,
                `Invalid port: '${options.port ?? ""}'`,
                ["Provide a positive integer port listened on the daemon host."],
              );
            }
            target = { runtime, source: "port", port } as unknown as PerfTarget;
          } else {
            const name = (options.name ?? "").trim();
            if (name === "") {
              throw new PerfError(PerfErrorCode.InvalidTarget, "Process name cannot be empty", ["Provide a non-empty process name."]);
            }
            target = { runtime, source: "name", name } as unknown as PerfTarget;
          }
        } else if (options.session !== undefined || hasTargetFlag(options)) {
          if (options.endpoint !== undefined || options.jmx !== undefined || options.remote !== undefined) {
            throw new PerfError(
              PerfErrorCode.InvalidTarget,
              "Continuous watch for endpoint targets must use direct endpoints, not the daemon watch",
              [
                "Use Go pprof or Node CDP endpoints directly without --daemon.",
                "Use --pid, --port or --name for daemon-side sampling.",
              ],
            );
          }
          target = await resolveTarget(options, context);
        } else {
          target = await resolveTarget(options, context);
        }
        executor = new DaemonCommandRunner(daemonClient);
      } else {
        target = await resolveTarget(options, context);
        if (target.remote === true || target.pid === 0) {
          throw new PerfError(
            PerfErrorCode.InvalidTarget,
            "Continuous watch for a remote target must run on the daemon host",
            [
              "Run `dap perf watch` with the daemon enabled on the target host.",
              "Go pprof and Node CDP endpoints support remote targets directly.",
            ],
          );
        }
      }
      const config = await ensurePerfConfig();
      const jsonLines = options.jsonLines === true;
      const tuiRequested = options.tui === true;
      const stdoutIsTTY = process.stdout.isTTY === true;
      const isCI = process.env["CI"] !== undefined && process.env["CI"] !== "";
      const presentation = decideWatchPresentation({ tuiRequested, jsonLines, stdoutIsTTY, ci: isCI });
      const useTui = presentation === "tui";
      if (tuiRequested && !useTui) {
        process.stderr.write(`${watchTuiFallbackHint(presentation)}\n`);
      }
      const rawSignals = (options.signals ?? "cpu,rss,threads")
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "");
      const intervalMs = parseDurationMs(options.interval, 1000);
      const durationMs = parseDurationMs(options.duration, 60_000);
      const alertExpressions = options.alert ?? [];
      if (useTui) {
        const initialSignals = normalizeWatchSignals(rawSignals.length === 0 ? ["cpu", "rss", "threads"] : rawSignals);
        const points: import("../../../perf/diagnostics/diagnose.js").TimelinePoint[] = [];
        const valuesBySignal: Record<string, number[]> = {};
        const lastBySignal: Record<string, number | undefined> = {};
        for (const signal of initialSignals) {
          valuesBySignal[signal] = [];
          lastBySignal[signal] = undefined;
        }
        const events: string[] = [];
        const visible = new Set<string>(initialSignals);
        const startedAt = Date.now();
        const targetLabel = formatWatchTargetLabel(target);
        let lineCount = 0;
        let alertTotal = 0;
        const renderTui = (): void => {
          const visibleSignals = initialSignals.filter((signal) => visible.has(signal));
          const lines = buildWatchTuiLines({
            targetLabel,
            elapsedMs: Date.now() - startedAt,
            budgetMs: durationMs,
            points: points.length,
            alerts: alertTotal,
            signals: visibleSignals,
            valuesBySignal,
            lastBySignal,
            events,
          });
          if (lineCount > 0) {
            process.stdout.write(`\x1B[${lineCount}A`);
          }
          for (const line of lines) {
            process.stdout.write(`\r\x1B[K${line}\n`);
          }
          lineCount = lines.length;
        };
        const stdinIsTTY = process.stdin.isTTY === true;
        let rawMode = false;
        let keyHandler: ((chunk: Buffer) => void) | undefined;
        const restoreTerminal = (): void => {
          if (keyHandler !== undefined) {
            try {
              process.stdin.removeListener("data", keyHandler);
            } catch {
              // Ignore
            }
            keyHandler = undefined;
          }
          if (rawMode) {
            try {
              (process.stdin as unknown as { setRawMode: (mode: boolean) => void }).setRawMode(false);
            } catch {
              // Ignore
            }
            rawMode = false;
          }
          try {
            process.stdout.write("\x1B[?25h");
          } catch {
            // Ignore
          }
        };
        if (stdinIsTTY) {
          try {
            process.stdout.write("\x1B[?25l");
            (process.stdin as unknown as { setRawMode: (mode: boolean) => void }).setRawMode(true);
            rawMode = true;
            process.stdin.resume();
            keyHandler = (chunk: Buffer): void => {
              const text = chunk.toString("utf8");
              if (text === "\x03" || text.toLowerCase() === "q" || text === "\x1b") {
                controller.abort();
                return;
              }
              const digit = Number.parseInt(text, 10);
              if (Number.isInteger(digit) && digit >= 1 && digit <= initialSignals.length) {
                const signal = initialSignals[digit - 1];
                if (signal !== undefined) {
                  if (visible.has(signal)) {
                    if (visible.size > 1) {
                      visible.delete(signal);
                    }
                  } else {
                    visible.add(signal);
                  }
                  renderTui();
                }
              }
            };
            process.stdin.on("data", keyHandler);
          } catch {
            restoreTerminal();
          }
        } else {
          try {
            process.stdout.write("\x1B[?25l");
          } catch {
            // Ignore
          }
        }
        const watchOptions = {
          signals: rawSignals,
          intervalMs,
          durationMs,
          alerts: alertExpressions,
          config,
          signal: controller.signal,
          ...(executor === undefined ? {} : { executor }),
          onPoint: (point: import("../../../perf/diagnostics/diagnose.js").TimelinePoint) => {
            points.push(point);
            for (const signal of initialSignals) {
              const value = watchPointValue(point, signal);
              if (value !== undefined) {
                valuesBySignal[signal]?.push(value);
                lastBySignal[signal] = value;
              }
            }
            const fired = checkWatchPointAlerts(point, alertExpressions);
            for (const alert of fired) {
              alertTotal += 1;
              events.push(`alert ${alert.expression} t=${alert.at}ms value=${alert.value}`);
            }
            const hasAnySignal = initialSignals.some((signal) => watchPointValue(point, signal) !== undefined);
            if (!hasAnySignal) {
              events.push(`sample t=${point.t}ms incomplete (no requested signal)`);
            }
            renderTui();
          },
        };
        let result;
        try {
          renderTui();
          try {
            result = await runWatch(target, watchOptions);
          } catch (error) {
            const code = (error as { code?: string }).code;
            const message = error instanceof Error ? error.message : String(error);
            const needsFallback =
              useDaemon &&
              (code === "unknown_command" ||
                code === "tool_not_found" ||
                /unknown command/i.test(message));
            if (!needsFallback) {
              throw error;
            }
            process.stderr.write("warning: daemon does not support perf watch, falling back to local sampling\n");
            const { executor: _dropped, ...localOptions } = watchOptions;
            result = await runWatch(target, localOptions);
          }
        } finally {
          restoreTerminal();
        }
        if (options.record === true) {
          await storeFor().save({
            report: result,
            target,
            scenario: "watch",
            tags: options.tag === undefined ? [] : [options.tag],
          });
        }
        process.stdout.write(
          `${JSON.stringify(
            {
              points: result.points.length,
              alerts: result.alerts,
              degradations: result.degradations,
              cancelled: result.cancelled,
              reason: result.reason ?? (result.cancelled ? "cancelled" : "completed"),
              execution: result.execution ?? (useDaemon ? "daemon" : "local"),
            },
            null,
            2,
          )}\n`,
        );
        if (result.cancelled) {
          process.exitCode = 130;
        } else if (result.alerts.length > 0 && options.failOnAlert === true) {
          process.exitCode = 6;
        }
        return;
      }
      const watchOptions = {
        signals: rawSignals,
        intervalMs,
        durationMs,
        alerts: alertExpressions,
        config,
        signal: controller.signal,
        ...(executor === undefined ? {} : { executor }),
        onPoint: (point: import("../../../perf/diagnostics/diagnose.js").TimelinePoint) => {
          if (jsonLines) {
            process.stdout.write(`${JSON.stringify(point)}\n`);
          } else {
            process.stdout.write(
              `t=${point.t}ms cpu=${point.cpuPercent ?? "-"} rss=${point.rssBytes ?? "-"} threads=${point.threadCount ?? "-"}\n`,
            );
          }
        },
      };
      let result;
      try {
        result = await runWatch(target, watchOptions);
      } catch (error) {
        const code = (error as { code?: string }).code;
        const message = error instanceof Error ? error.message : String(error);
        const needsFallback =
          useDaemon &&
          (code === "unknown_command" ||
            code === "tool_not_found" ||
            /unknown command/i.test(message));
        if (!needsFallback) {
          throw error;
        }
        process.stderr.write("warning: daemon does not support perf watch, falling back to local sampling\n");
        const { executor: _dropped, ...localOptions } = watchOptions;
        result = await runWatch(target, localOptions);
      }
      if (options.record === true) {
        await storeFor().save({
          report: result,
          target,
          scenario: "watch",
          tags: options.tag === undefined ? [] : [options.tag],
        });
      }
      if (!jsonLines) {
        process.stdout.write(
          `${JSON.stringify(
            {
              points: result.points.length,
              alerts: result.alerts,
              degradations: result.degradations,
              cancelled: result.cancelled,
              reason: result.reason ?? (result.cancelled ? "cancelled" : "completed"),
              execution: result.execution ?? (useDaemon ? "daemon" : "local"),
            },
            null,
            2,
          )}\n`,
        );
      }
      if (result.cancelled) {
        process.exitCode = 130;
      } else if (result.alerts.length > 0 && options.failOnAlert === true) {
        process.exitCode = 6;
      }
    } catch (error) {
      handleFailure(error, outputMode);
    } finally {
      process.removeListener("SIGINT", onSigint);
    }
  });
}
