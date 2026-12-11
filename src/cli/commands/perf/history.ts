import type { Command, PerfCommandContext, PerfTargetOptions, TrendMetricName, UnifiedMetric } from "./shared.js";
import { targetFlags } from "./meta.js";
import { markDeprecatedAlias } from "../../command-meta.js";

type Shared = typeof import("./shared.js");

/** Perf-domain helpers load on first execution, not at registration time. */
const loadShared = (): Promise<Shared> => import("./shared.js");

export function registerHistoryCommands(perf: Command, context: PerfCommandContext): void {
  // Canonical namespace is `perf history`; `runs` stays as a compatibility alias.
  const history = perf.command("history").alias("runs").description("List, show, compare and remove stored perf runs");

  history
    .command("list")
    .description("List stored runs")
    .option("--pid <pid>", "Filter by target PID")
    .option("--last <n>", "Number of runs to show")
    .option("--json", "Output in JSON format")
    .option("--format <format>", "Output format: text, json, md or markdown")
    .action(async (options: PerfTargetOptions) => {
      const {
        emitTable,
        handleFailure,
        outputModeOf,
        perfCommandState,
        storeFor,
        toInt,
      } = await loadShared();
      const outputMode = outputModeOf(options, context);
      try {
        const records = await storeFor().list({
          ...(options.pid === undefined ? {} : { pid: toInt(options.pid, 0) }),
          ...(options.last === undefined ? {} : { last: toInt(options.last, 20) }),
        });
        const json = outputMode === "json" || perfCommandState.format === "json";
        if (json) {
          process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
          return;
        }
        emitTable(
          ["ID", "Created", "PID", "Runtime", "Scenario", "Tags"],
          records.map((record) => [
            record.id,
            record.createdAt,
            String(record.target.pid),
            record.target.runtime,
            record.scenario,
            record.tags.join(","),
          ]),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  history
    .command("show")
    .description("Show a stored run and its report")
    .argument("<id>", "Run id, latest or latest~N")
    .option("--json", "Output in JSON format")
    .option("--format <format>", "Output format: text, json, md or markdown")
    .action(async (id: string, options: PerfTargetOptions) => {
      const {
        emitResult,
        handleFailure,
        outputModeOf,
        storeFor,
      } = await loadShared();
      const outputMode = outputModeOf(options, context);
      try {
        const store = storeFor();
        const resolved = await store.resolveRef(id);
        const { record, report } = await store.show(resolved);
        emitResult("run", { record, report }, outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  history
    .command("rm")
    .description("Remove a stored run or runs older than a duration")
    .argument("[id]", "Run id")
    .option("--older-than <time>", "Remove runs older than this duration, e.g. 30d")
    .option("--json", "Output in JSON format")
    .action(async (id: string | undefined, options: PerfTargetOptions) => {
      const {
        PerfError,
        PerfErrorCode,
        handleFailure,
        outputModeOf,
        parseDurationMs,
        storeFor,
        writeSuccess,
      } = await loadShared();
      const outputMode = outputModeOf(options, context);
      try {
        const store = storeFor();
        if (options.olderThan !== undefined) {
          const removed = await store.removeOlderThan(parseDurationMs(options.olderThan, 30 * 86_400_000));
          writeSuccess(`Removed ${removed} run(s)`, outputMode);
          return;
        }
        if (id === undefined) {
          throw new PerfError(
            PerfErrorCode.InvalidInput,
            "history rm requires a run id or --older-than",
            ["Pass a run id or use --older-than 30d."],
          );
        }
        const removed = await store.remove(id);
        writeSuccess(removed ? `Removed ${id}` : `Run ${id} was not found`, outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  registerCompare(history, false);
  registerCompare(perf, true);
  registerTrend(history, false);
  registerTrend(perf, true);

  perf
    .command("report")
    .description("Render a stored run or report file as HTML, Markdown or JSON (delivery; sampling stays in `run`)")
    .argument("<ref>", "Run id, latest, latest~N or report file")
    .option("--html", "Render a single-file HTML report (same as --format html)")
    .option("--md", "Render Markdown (same as --format md)")
    .option("--json", "Render JSON (same as --format json)")
    .option("--out <path>", "Write the report to a file (alias: --output)")
    .option("--output <path>", "Write the report to a file")
    .option("--format <format>", "Output format: html, json, md or markdown")
    .action(async (ref: string, options: PerfTargetOptions & { html?: boolean; md?: boolean }) => {
      const {
        handleFailure,
        outputModeOf,
        perfCommandState,
        readReportRef,
        renderHtmlReport,
        renderResultMarkdown,
        storeFor,
        writeOutputFile,
        writeSuccess,
      } = await loadShared();
      const outputMode = outputModeOf(options, context);
      try {
        const store = storeFor();
        const report = await readReportRef(store, ref);
        const format = options.html === true ? "html" : perfCommandState.format;
        const content = format === "html"
          ? renderHtmlReport(report)
          : format === "md" || options.md === true
            ? renderResultMarkdown("report", report)
            : `${JSON.stringify(report, null, 2)}\n`;
        const outPath = options.output ?? options.out;
        if (outPath !== undefined) {
          await writeOutputFile(outPath, content);
          writeSuccess(`Report written to ${outPath}`, outputMode);
        } else {
          process.stdout.write(content);
        }
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  perf
    .command("bundle")
    .description("Export an incident bundle for a stored run")
    .argument("<ref>", "Run id, latest or latest~N")
    .option("--out <path>", "Bundle directory or .tar.gz path (alias: --output)", "incident.tar.gz")
    .option("--output <path>", "Bundle directory or .tar.gz path")
    .option("--include-artifacts", "Copy artifact files into the bundle")
    .option("--no-redact", "Disable credential and path redaction")
    .option("--json", "Output in JSON format")
    .action(async (ref: string, options: PerfTargetOptions & { out?: string; includeArtifacts?: boolean; redact?: boolean }) => {
      const {
        createBundle,
        emitResult,
        handleFailure,
        outputModeOf,
        storeFor,
      } = await loadShared();
      const outputMode = outputModeOf(options, context);
      try {
        const store = storeFor();
        const id = await store.resolveRef(ref);
        const result = await createBundle(store, id, {
          outPath: options.output ?? options.out ?? "incident.tar.gz",
          includeArtifacts: options.includeArtifacts === true,
          redact: options.redact !== false,
        });
        emitResult("bundle", result, outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  perf
    .command("gate")
    .description("Fail when metrics regress beyond thresholds (CI)")
    .option("--baseline <ref>", "Baseline run id, latest~N or report file")
    .option("--current <ref>", "Current run id, latest or report file", "latest")
    .option("--max-cpu-regression <value>", "Allowed CPU regression, e.g. 10%")
    .option("--max-rss-regression <value>", "Allowed RSS regression, e.g. 20MB")
    .option("--max-gc-pause-regression <value>", "Allowed GC pause regression, e.g. 50ms")
    .option("--json", "Output in JSON format")
    .option("--format <format>", "Output format: text, json, md or markdown")
    .action(async (options: PerfTargetOptions & {
      baseline?: string;
      current?: string;
      maxCpuRegression?: string;
      maxRssRegression?: string;
      maxGcPauseRegression?: string;
    }) => {
      const {
        PerfError,
        PerfErrorCode,
        evaluateGate,
        handleFailure,
        outputModeOf,
        parseThreshold,
        perfCommandState,
        readReportRef,
        renderResultMarkdown,
        storeFor,
      } = await loadShared();
      const outputMode = outputModeOf(options, context);
      try {
        if (options.baseline === undefined) {
          throw new PerfError(
            PerfErrorCode.InvalidInput,
            "gate requires --baseline",
            ["Pass a baseline run id, latest~N or a report file."],
          );
        }
        const store = storeFor();
        const baseline = await readReportRef(store, options.baseline);
        const currentRef = options.current ?? "latest";
        const current = await readReportRef(store, currentRef);
        const thresholds = [
          ...(options.maxCpuRegression === undefined ? [] : [parseThreshold("cpu", options.maxCpuRegression)]),
          ...(options.maxRssRegression === undefined ? [] : [parseThreshold("rss", options.maxRssRegression)]),
          ...(options.maxGcPauseRegression === undefined ? [] : [parseThreshold("gcPause", options.maxGcPauseRegression)]),
        ];
        if (thresholds.length === 0) {
          throw new PerfError(
            PerfErrorCode.InvalidInput,
            "gate requires at least one regression threshold",
            ["Use --max-cpu-regression, --max-rss-regression or --max-gc-pause-regression."],
          );
        }
        const result = evaluateGate(baseline, current, thresholds, {
          baselineRunId: options.baseline,
          currentRunId: currentRef,
        });
        const json = outputMode === "json" || perfCommandState.format === "json";
        const content = json
          ? `${JSON.stringify(result, null, 2)}\n`
          : renderResultMarkdown("gate", { findings: result.violations, metrics: result.metrics, pass: result.pass });
        process.stdout.write(content);
        if (!result.pass) {
          process.exitCode = 7;
        }
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  const artifacts = perf.command("artifacts").description("List and clean local perf artifacts");
  artifacts
    .command("list")
    .description("List local profiling artifacts")
    .option("--dir <path>", "Directory to scan")
    .option("--json", "Output in JSON format")
    .option("--format <format>", "Output format: text, json, md or markdown")
    .action(async (options: PerfTargetOptions & { dir?: string }) => {
      const shared = await loadShared();
      const {
        emitTable,
        handleFailure,
        listArtifacts,
        outputModeOf,
        perfCommandState,
      } = shared;
      const outputMode = outputModeOf(options, context);
      try {
        const directory = options.dir ?? shared.perfConfigCache.outputDir ?? ".";
        const entries = await listArtifacts(directory);
        const json = outputMode === "json" || perfCommandState.format === "json";
        if (json) {
          process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
          return;
        }
        emitTable(
          ["Path", "Bytes", "Modified"],
          entries.map((entry) => [entry.path, String(entry.bytes), entry.modifiedAt]),
          outputMode,
        );
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });
  artifacts
    .command("clean")
    .description("Remove old local profiling artifacts")
    .option("--dir <path>", "Directory to scan")
    .option("--older-than <time>", "Minimum age, e.g. 7d", "7d")
    .option("--json", "Output in JSON format")
    .action(async (options: PerfTargetOptions & { dir?: string }) => {
      const shared = await loadShared();
      const {
        cleanArtifacts,
        emitResult,
        handleFailure,
        outputModeOf,
        parseDurationMs,
      } = shared;
      const outputMode = outputModeOf(options, context);
      try {
        const directory = options.dir ?? shared.perfConfigCache.outputDir ?? ".";
        const result = await cleanArtifacts(directory, parseDurationMs(options.olderThan, 7 * 86_400_000));
        emitResult("artifacts.clean", result, outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  targetFlags(
    perf
      .command("probe")
      .description("Discover processes or resolve a target (process discovery; for capabilities use `list`)")
      .option("--jvm", "Only list JVM processes")
      .option("--go", "Only list Go / native candidate processes")
      .option("--python", "Only list Python processes")
      .option("--node", "Only list Node processes")
      .option("--all", "List all discoverable processes"),
  ).action(async (options: PerfTargetOptions & { jvm?: boolean; go?: boolean; python?: boolean; node?: boolean; all?: boolean }) => {
    const {
      createAnalyzer,
      emitResult,
      emitTable,
      handleFailure,
      hasTargetFlag,
      outputModeOf,
      resolveTarget,
      runtimeOf,
      writeMessage,
    } = await loadShared();
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      if (hasTargetFlag(options)) {
        const target = await resolveTarget(options, context);
        emitResult("target", target, outputMode);
        return;
      }

      const wantAllProcesses =
        options.all === true ||
        options.go === true ||
        options.python === true ||
        options.node === true ||
        (options.jvm !== true && hasTargetFlag(options) === false && options.runtime !== undefined);

      if (wantAllProcesses) {
        const runtimeOverride = runtimeOf(options.runtime);
        const filters: string[] = [];
        if (options.jvm === true) {
          filters.push("jvm");
        }
        if (options.go === true) {
          filters.push("go", "native");
        }
        if (options.python === true) {
          filters.push("python");
        }
        if (options.node === true) {
          filters.push("js");
        }
        if (runtimeOverride !== undefined) {
          filters.push(runtimeOverride);
          if (runtimeOverride === "go") {
            filters.push("native");
          }
        }
        const processes = await analyzer.probe.listProcesses();
        const selected = filters.length === 0
          ? processes
          : processes.filter((entry) => filters.includes(entry.runtime));
        if (selected.length === 0) {
          writeMessage("No matching processes found", outputMode);
          return;
        }
        emitTable(
          ["PID", "Name", "Runtime", "Command"],
          selected.map((entry) => [
            String(entry.pid),
            entry.name,
            entry.runtime,
            entry.command.slice(0, 80),
          ]),
          outputMode,
        );
        return;
      }

      const processes = await analyzer.probe.listJvms();
      if (processes.length === 0) {
        writeMessage("No JVM processes found", outputMode);
        return;
      }
      emitTable(
        ["PID", "Main Class", "Args"],
        processes.map((entry) => [String(entry.pid), entry.mainClass ?? "-", entry.args.join(" ").slice(0, 80)]),
        outputMode,
      );
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  function registerCompare(parent: Command, asAlias: boolean): void {
    const cmd = parent
      .command("compare")
      .description("Compare metrics between two stored runs or report files (for live heap growth use `run mem.diff`)")
      .argument("<baseline>", "Baseline run id, latest~N or report file")
      .argument("<current>", "Current run id, latest or report file")
      .option("--metrics <list>", "Comma list: cpu,rss,heap,gcPause,gcCount,threads", "cpu,rss,heap,gcPause,threads")
      .option("--json", "Output in JSON format")
      .option("--format <format>", "Output format: text, json, md or markdown")
      .action(async (baselineRef: string, currentRef: string, options: PerfTargetOptions & { metrics?: string }) => {
        const {
          caliberNoteFor,
          emitTable,
          formatMetricValue,
          handleFailure,
          outputModeOf,
          perfCommandState,
          readUnifiedMetrics,
          storeFor,
          writeMessage,
        } = await loadShared();
        const outputMode = outputModeOf(options, context);
        try {
          const store = storeFor();
          const allowed: TrendMetricName[] = ["cpu", "rss", "heap", "gcPause", "gcCount", "threads"];
          const names = (options.metrics ?? "cpu,rss,heap,gcPause,threads")
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry): entry is TrendMetricName =>
              (allowed as string[]).includes(entry),
            );
          const baselineUnified = (await readUnifiedMetrics(store, baselineRef)).snapshot;
          const currentUnified = (await readUnifiedMetrics(store, currentRef)).snapshot;
          const rows = names.map((name) => {
            const base: UnifiedMetric = baselineUnified[name];
            const curr: UnifiedMetric = currentUnified[name];
            const baseValue = base.status === "ok" ? base.value : undefined;
            const currValue = curr.status === "ok" ? curr.value : undefined;
            return {
              metric: name,
              unit: base.unit,
              baseline: baseValue,
              current: currValue,
              delta: baseValue === undefined || currValue === undefined ? undefined : currValue - baseValue,
              baselineStatus: base.status,
              currentStatus: curr.status,
              baselineSource: base.source,
              currentSource: curr.source,
            };
          });
          const calibers: Record<string, string> = {};
          for (const name of names) {
            calibers[name] = caliberNoteFor(name);
          }
          const json = outputMode === "json" || perfCommandState.format === "json";
          if (json) {
            process.stdout.write(`${JSON.stringify({ baseline: baselineRef, current: currentRef, rows, calibers }, null, 2)}\n`);
            return;
          }
          if (perfCommandState.format === "md") {
            const lines = [
              `| Metric | Baseline | Current | Delta | Unit |`,
              `| --- | --- | --- | --- | --- |`,
              ...rows.map((row) =>
                `| ${row.metric} | ${row.baseline === undefined ? "unavailable" : formatMetricValue(row.metric, row.baseline)} | ${row.current === undefined ? "unavailable" : formatMetricValue(row.metric, row.current)} | ${row.delta === undefined ? "unavailable" : row.delta.toFixed(2)} | ${row.unit} |`,
              ),
            ];
            process.stdout.write(`${lines.join("\n")}\n`);
            for (const [metric, note] of Object.entries(calibers)) {
              process.stdout.write(`- ${metric}: ${note}\n`);
            }
            return;
          }
          emitTable(
            ["Metric", "Baseline", "Current", "Delta", "Unit"],
            rows.map((row) => [
              row.metric,
              row.baseline === undefined ? "unavailable" : formatMetricValue(row.metric, row.baseline),
              row.current === undefined ? "unavailable" : formatMetricValue(row.metric, row.current),
              row.delta === undefined ? "unavailable" : row.delta.toFixed(2),
              row.unit,
            ]),
            outputMode,
          );
          for (const [metric, note] of Object.entries(calibers)) {
            writeMessage(`caliber ${metric}: ${note}`, outputMode);
          }
        } catch (error) {
          handleFailure(error, outputMode);
        }
      });
    if (asAlias) markDeprecatedAlias(cmd, "perf history");
  }

  function registerTrend(parent: Command, asAlias: boolean): void {
    const cmd = targetFlags(
      parent
        .command("trend")
        .description("Show metric trends across stored runs, grouped by runtime")
        .option("--metric <metric>", "cpu, rss, heap, gcPause, gcCount or threads", "rss")
        .option("--metrics <list>", "Comma list overriding --metric, e.g. rss,heap,gcPause")
        .option("--last <n>", "Number of runs to include", "20"),
    ).action(async (options: PerfTargetOptions & { metric?: string; metrics?: string; runtime?: string; last?: string }) => {
      const {
        PerfError,
        PerfErrorCode,
        caliberNoteFor,
        computeUnifiedTrendStats,
        emitResult,
        emitTable,
        extractUnifiedMetrics,
        formatMetricValue,
        handleFailure,
        outputModeOf,
        perfCommandState,
        renderTrendMarkdown,
        storeFor,
        toInt,
        writeMessage,
      } = await loadShared();
      const outputMode = outputModeOf(options, context);
      try {
        const store = storeFor();
        const allowed: TrendMetricName[] = ["cpu", "rss", "heap", "gcPause", "gcCount", "threads"];
        const requested: TrendMetricName[] = options.metrics === undefined
          ? [((options.metric ?? "rss") as string).trim() as TrendMetricName]
          : options.metrics.split(",").map((entry) => entry.trim() as TrendMetricName);
        const metrics = requested.filter((entry): entry is TrendMetricName =>
          (allowed as string[]).includes(entry),
        );
        if (metrics.length === 0) {
          throw new PerfError(
            PerfErrorCode.InvalidInput,
            `Unknown metric '${options.metrics ?? options.metric}'`,
            ["Use one of: cpu, rss, heap, gcPause, gcCount, threads."],
          );
        }
        const runtimeFilter = options.runtime?.trim();
        const records = await store.list({
          ...(options.pid === undefined ? {} : { pid: toInt(options.pid, 0) }),
          last: toInt(options.last, 20),
        });
        const ordered = [...records].reverse();
        const filtered = runtimeFilter === undefined || runtimeFilter === "" || runtimeFilter === "all"
          ? ordered
          : ordered.filter((record) => record.target.runtime === runtimeFilter);
        const perMetric: Array<{
          metric: TrendMetricName;
          unit: string;
          direction: string;
          changeRate: number;
          first: number | undefined;
          last: number | undefined;
          available: number;
          missing: number;
          notApplicable: number;
          caliber: string;
          points: Array<{ runId: string; createdAt: string; runtime: string; value: number | undefined; status: string; source: string; display: string }>;
          byRuntime: Record<string, { direction: string; changeRate: number; available: number; missing: number }>;
        }> = [];
        for (const metric of metrics) {
          const snapshots: UnifiedMetric[] = [];
          const points: Array<{ runId: string; createdAt: string; runtime: string; value: number | undefined; status: string; source: string; display: string }> = [];
          for (const record of filtered) {
            let snapshot: UnifiedMetric;
            const stored = record.metrics?.[metric];
            if (stored !== undefined) {
              snapshot = stored;
            } else {
              try {
                const fromIndex = (await store.indexEntries()).find((entry) => entry.id === record.id)?.metrics?.[metric];
                if (fromIndex !== undefined) {
                  snapshot = fromIndex;
                } else {
                  const report = await store.getReport(record.id);
                  snapshot = extractUnifiedMetrics(report, { fallback: true })[metric];
                }
              } catch {
                snapshot = { name: metric, value: undefined, unit: "", source: "fallback" as const, status: "missing" as const };
              }
            }
            snapshots.push(snapshot);
            points.push({
              runId: record.id,
              createdAt: record.createdAt,
              runtime: record.target.runtime,
              value: snapshot.status === "ok" ? snapshot.value : undefined,
              status: snapshot.status,
              source: snapshot.source,
              display: snapshot.status === "ok" && snapshot.value !== undefined
                ? formatMetricValue(metric, snapshot.value)
                : "unavailable",
            });
          }
          const stats = computeUnifiedTrendStats(snapshots);
          const byRuntime: Record<string, { direction: string; changeRate: number; available: number; missing: number }> = {};
          const groups = new Map<string, UnifiedMetric[]>();
          for (let index = 0; index < filtered.length; index += 1) {
            const runtime = filtered[index]?.target.runtime ?? "unknown";
            const list = groups.get(runtime) ?? [];
            const entry = snapshots[index];
            if (entry !== undefined) {
              list.push(entry);
            }
            groups.set(runtime, list);
          }
          for (const [runtime, list] of groups) {
            const groupStats = computeUnifiedTrendStats(list);
            byRuntime[runtime] = {
              direction: groupStats.direction,
              changeRate: groupStats.changeRate,
              available: groupStats.available,
              missing: groupStats.missing + groupStats.notApplicable,
            };
          }
          perMetric.push({
            metric,
            unit: snapshots[0]?.unit ?? "",
            direction: stats.direction,
            changeRate: stats.changeRate,
            first: stats.first,
            last: stats.last,
            available: stats.available,
            missing: stats.missing,
            notApplicable: stats.notApplicable,
            caliber: caliberNoteFor(metric),
            points,
            byRuntime,
          });
        }
        const result = { metrics: perMetric, runs: filtered.length };
        const json = outputMode === "json" || perfCommandState.format === "json";
        if (json) {
          emitResult("trend", result, outputMode);
          return;
        }
        if (perfCommandState.format === "md") {
          for (const entry of perMetric) {
            process.stdout.write(
              renderTrendMarkdown(
                entry.metric,
                entry.points.map((point) => ({
                  runId: point.runId,
                  createdAt: point.createdAt,
                  runtime: point.runtime,
                  display: point.display,
                  raw: point.value,
                  status: point.status as "ok" | "missing" | "notApplicable",
                })),
                { direction: entry.direction, changeRate: entry.changeRate, missing: entry.missing + entry.notApplicable },
              ),
            );
            process.stdout.write(`caliber: ${entry.caliber}\n`);
          }
          return;
        }
        for (const entry of perMetric) {
          writeMessage(
            `${entry.metric}: ${entry.direction} ${entry.changeRate.toFixed(2)}% available=${entry.available} missing=${entry.missing} notApplicable=${entry.notApplicable} (${entry.caliber})`,
            outputMode,
          );
          emitTable(
            ["Run", "Created", "Runtime", "Value", "Status"],
            entry.points.map((point) => [
              point.runId,
              point.createdAt,
              point.runtime,
              point.display,
              point.status === "ok" ? point.source : point.status,
            ]),
            outputMode,
          );
          for (const [runtime, group] of Object.entries(entry.byRuntime)) {
            writeMessage(
              `  ${runtime}: ${group.direction} ${group.changeRate.toFixed(2)}% available=${group.available} missing=${group.missing}`,
              outputMode,
            );
          }
        }
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });
    if (asAlias) markDeprecatedAlias(cmd, "perf history");
  }
}
