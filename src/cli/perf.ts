/**
 * dap perf — performance analysis command group
 *
 * Resolves targets via --pid / --port / --name / --endpoint / --jmx /
 * --session, runs the matching PerfAnalyzer workflow and prints text or
 * JSON. High-risk commands need both allowDestructive config (or
 * --allow-destructive) and explicit --yes.
 */

import type { Command } from "commander";
import { SessionManager } from "../session/manager.js";
import type { OutputMode } from "../session/manager.js";
import type { DaemonClient } from "../daemon/index.js";
import { DaemonCommands } from "../daemon/index.js";
import { createPerfAnalyzer } from "../perf/index.js";
import type { PerfAnalyzer } from "../perf/index.js";
import {
  filterPerfCapabilities,
  getPerfCapability,
  suggestPerfCapabilities,
} from "../perf/catalog.js";
import type { PerfCapability } from "../perf/catalog.js";
import {
  buildAgentManifest,
  renderAgentManifestMarkdown,
  renderCapabilityListMarkdown,
  renderResultMarkdown,
  renderTrendMarkdown,
} from "../perf/output/markdown.js";
import { wrapPerfResult } from "../perf/schema.js";
import { runDoctor } from "../perf/diagnostics/doctor.js";
import { runDiagnose } from "../perf/diagnostics/diagnose.js";
import { RunStore, readReportRef, readUnifiedMetrics } from "../perf/store.js";
import {
  checkWatchPointAlerts,
  decideWatchPresentation,
  formatWatchStatusLine,
  normalizeWatchSignals,
  renderWatchSparkline,
  watchPointValue,
  watchTuiFallbackHint,
} from "../perf/watch.js";
import { runWatch } from "../perf/watch.js";
import { renderHtmlReport } from "../perf/output/html.js";
import { createBundle } from "../perf/output/bundle.js";
import {
  caliberNoteFor,
  computeUnifiedTrendStats,
  evaluateGate,
  extractUnifiedMetrics,
  formatMetricValue,
  parseThreshold,
} from "../perf/gate.js";
import type { TrendMetricName, UnifiedMetric } from "../perf/gate.js";
import { listArtifacts, cleanArtifacts } from "../perf/artifacts.js";
import type { PerfConfig } from "../types/config.js";
import { DaemonCommandRunner } from "../perf/runners/daemon-runner.js";
import { SshCommandRunner, parseSshEndpoint } from "../perf/runners/ssh-runner.js";
import type { ExternalCommandRunner } from "../perf/runners/runner.js";
import { TargetResolver } from "../perf/target.js";
import { PerfError, PerfErrorCode } from "../perf/errors.js";
import { requireDestructiveConsent } from "../perf/security.js";
import type { PerfTarget } from "../perf/types.js";
import { writeError, writeMessage, writeResult, writeSuccess, writeTable } from "./formatter.js";

/** Shared target options for every perf subcommand */
export interface PerfTargetOptions {
  pid?: string;
  port?: string;
  name?: string;
  endpoint?: string;
  jmx?: string;
  jmxUser?: string;
  jmxPassword?: string;
  remote?: string;
  session?: string;
  json?: boolean;
  yes?: boolean;
  allowDestructive?: boolean;
  outputFile?: string;
  format?: string;
  duration?: string;
  timeout?: string;
  runtime?: string;
  envelope?: boolean;
  interval?: string;
  top?: string;
  live?: boolean;
  file?: string;
  log?: string;
  settings?: string;
  event?: string;
  cmd?: string;
  onlyDeadlocks?: boolean;
  samples?: string;
  tool?: string;
  mode?: string;
  command?: string[];
  capture?: string;
  baselineFile?: string;
  out?: string;
  dir?: string;
  benchTime?: string;
  profiles?: string;
  folded?: string;
  pprof?: string;
  url?: string;
  server?: string;
  app?: string;
  scenario?: string;
  group?: string;
  last?: string;
  olderThan?: string;
  symbolize?: boolean;
  binary?: string;
  debuginfodUrl?: string;
}

interface PerfCommandContext {
  sessionManager: SessionManager;
  getOutputMode: () => OutputMode;
  isDaemonMode: () => boolean;
  getDaemonClient: () => DaemonClient | null;
}

function exitCodeFor(error: unknown): number {
  if (error instanceof PerfError) {
    switch (error.code) {
      case "perf.tool_not_found":
      case "perf.unsupported_platform":
      case "perf.jmx_unsupported":
        return 3;
      case "perf.permission_denied":
      case "perf.attach_failed":
      case "perf.jmx_auth_failed":
        return 4;
      case "perf.invalid_target":
      case "perf.jmx_unreachable":
      case "perf.invalid_input":
        return 2;
      case "perf.not_implemented":
        return 3;
      default:
        return 1;
    }
  }
  return 1;
}

/** Short label for the fixed TUI status line (target identity only) */
export function formatWatchTargetLabel(target: PerfTarget): string {
  if (typeof target.name === "string" && target.name !== "") {
    return `pid=${target.pid} ${target.name}`;
  }
  return `pid=${target.pid}`;
}

/** One input row for the TUI trend area */
export interface WatchTuiSignalRow {
  signal: string;
  sparkline: string;
  last: string;
  available: boolean;
}

/** Build TUI lines from cached points: status, one trend row per signal, recent events */
export function buildWatchTuiLines(input: {
  targetLabel: string;
  elapsedMs: number;
  budgetMs: number;
  points: number;
  alerts: number;
  signals: string[];
  valuesBySignal: Record<string, number[]>;
  lastBySignal: Record<string, number | undefined>;
  events: string[];
}): string[] {
  const lines: string[] = [];
  lines.push(formatWatchStatusLine({
    targetLabel: input.targetLabel,
    elapsedMs: input.elapsedMs,
    budgetMs: input.budgetMs,
    points: input.points,
    alerts: input.alerts,
  }));
  for (const signal of input.signals) {
    const values = input.valuesBySignal[signal] ?? [];
    const sparkline = renderWatchSparkline(values, 30);
    const last = input.lastBySignal[signal];
    const suffix = last === undefined ? "unavailable" : `last=${last}`;
    lines.push(`${signal.padEnd(10, " ")} ${sparkline} ${suffix}`);
  }
  const recent = input.events.slice(-5);
  if (recent.length === 0) {
    lines.push("no alerts or sampling failures yet (q quit, 1-8 toggle signal)");
  } else {
    for (const event of recent) {
      lines.push(event.slice(0, 200));
    }
  }
  return lines;
}

function toInt(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Output format used by perf results */
type PerfFormat = "text" | "json" | "md";

let currentFormat: PerfFormat = "text";
let currentEnvelope = false;

/** Cache the PerfConfig loaded from file / environment once per process */
let perfConfigCache: Partial<PerfConfig> = {};
let perfConfigLoaded = false;

async function ensurePerfConfig(): Promise<Partial<PerfConfig>> {
  if (perfConfigLoaded) {
    return perfConfigCache;
  }
  perfConfigLoaded = true;
  try {
    const { ConfigLoader } = await import("../config/loader.js");
    const appConfig = await new ConfigLoader().load();
    const raw = appConfig.plugins["perf"];
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      perfConfigCache = raw as Partial<PerfConfig>;
    }
  } catch {
    perfConfigCache = {};
  }
  return perfConfigCache;
}

function formatFromOptions(options: { json?: boolean; format?: string }): PerfFormat {
  if (options.json === true) {
    return "json";
  }
  const format = options.format?.trim().toLowerCase();
  if (format === "md" || format === "markdown") {
    return "md";
  }
  if (format === "json") {
    return "json";
  }
  return "text";
}

/** Parse durations such as 500ms, 5s, 2m or a plain millisecond number */
function parseDurationMs(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i.exec(value.trim());
  if (match === null) {
    return fallback;
  }
  const amount = Number.parseFloat(match[1] ?? "");
  if (!Number.isFinite(amount)) {
    return fallback;
  }
  const unit = (match[2] ?? "ms").toLowerCase();
  const factor = unit === "d"
    ? 86_400_000
    : unit === "h"
      ? 3_600_000
      : unit === "m"
        ? 60_000
        : unit === "s"
          ? 1_000
          : 1;
  return Math.round(amount * factor);
}

const PERF_RUNTIMES = [
  "jvm",
  "go",
  "python",
  "js",
  "rust",
  "dotnet",
  "ruby",
  "php",
  "native",
  "unknown",
] as const;

function runtimeOf(value: string | undefined): import("../perf/types.js").PerfRuntime | undefined {
  if (value === undefined || value === "" || value === "auto") {
    return undefined;
  }
  if ((PERF_RUNTIMES as readonly string[]).includes(value)) {
    return value as import("../perf/types.js").PerfRuntime;
  }
  throw new PerfError(
    PerfErrorCode.InvalidInput,
    `Unsupported runtime '${value}'`,
    [`Use one of: auto, ${PERF_RUNTIMES.join(", ")}.`],
  );
}

async function resolveTarget(
  options: PerfTargetOptions,
  context: PerfCommandContext,
): Promise<PerfTarget> {
  const resolver = new TargetResolver();
  const sessionId = options.session as string | undefined;
  const runtime = runtimeOf(options.runtime);

  if (options.jmx !== undefined) {
    return resolver.resolve({ jmxEndpoint: options.jmx });
  }
  if (options.remote !== undefined) {
    const { remoteTargetFromEndpoint } = await import("../perf/runners/remote.js");
    return remoteTargetFromEndpoint(options.remote, runtime ?? "unknown");
  }
  if (options.pid !== undefined) {
    return resolver.resolve({
      pid: toInt(options.pid, -1),
      ...(runtime === undefined ? {} : { runtime }),
      ...(sessionId === undefined ? {} : { sessionId }),
    });
  }
  if (options.port !== undefined) {
    return resolver.resolve({
      port: toInt(options.port, -1),
      ...(runtime === undefined ? {} : { runtime }),
      ...(sessionId === undefined ? {} : { sessionId }),
    });
  }
  if (options.name !== undefined) {
    return resolver.resolve({
      name: options.name,
      ...(runtime === undefined ? {} : { runtime }),
      ...(sessionId === undefined ? {} : { sessionId }),
    });
  }
  if (options.endpoint !== undefined) {
    return resolver.resolve({
      endpoint: options.endpoint,
      ...(runtime === undefined ? {} : { runtime }),
      ...(sessionId === undefined ? {} : { sessionId }),
    });
  }
  if (sessionId !== undefined) {
    const daemonClient = context.getDaemonClient();
    if (context.isDaemonMode() && daemonClient !== null) {
      try {
        const hint = (await daemonClient.request(
          DaemonCommands.perfResolveTarget,
          {},
          sessionId,
        )) as PerfTarget | null;
        if (hint !== null && typeof hint === "object" && "pid" in hint) {
          return hint as PerfTarget;
        }
      } catch {
        // Fall through to local session lookup
      }
    }
    const session = context.sessionManager.getSession(sessionId);
    if (session) {
      const { supportsPerf } = await import("../perf/capability.js");
      const client = session.client as unknown;
      if (supportsPerf(client)) {
        const hint = await (client as { resolvePerfTargetHint: () => Promise<import("../perf/types.js").PerfTargetHint | null> }).resolvePerfTargetHint();
        if (hint !== null) {
          return resolver.resolveFromHint(hint, { sessionId });
        }
      }
    }
    throw new PerfError(
      "perf.invalid_target" as never,
      `Session '${sessionId}' did not provide a performance target`,
      ["Pass --pid, --port, --name or --endpoint explicitly."],
    );
  }
  throw new PerfError(
    "perf.invalid_target" as never,
    "No performance target specified",
    ["Use --pid, --port, --name, --endpoint, --jmx or --session."],
  );
}

function createRunner(
  options: PerfTargetOptions,
  context?: PerfCommandContext,
): ExternalCommandRunner | undefined {
  const endpoint = options.remote ?? options.endpoint;
  if (endpoint !== undefined && endpoint.startsWith("ssh://")) {
    return new SshCommandRunner(parseSshEndpoint(endpoint));
  }
  if (context !== undefined && context.isDaemonMode()) {
    const client = context.getDaemonClient();
    if (client !== null) {
      return new DaemonCommandRunner(client);
    }
  }
  return undefined;
}

function createAnalyzer(
  options: PerfTargetOptions,
  context?: PerfCommandContext,
): PerfAnalyzer {
  const runner = createRunner(options, context);
  const config: Partial<PerfConfig> = {
    ...perfConfigCache,
    ...(options.allowDestructive === true ? { allowDestructive: true } : {}),
    ...(options.timeout === undefined ? {} : { timeout: toInt(options.timeout, 30000) }),
    ...(options.debuginfodUrl === undefined || options.debuginfodUrl.trim() === "" ? {} : { debuginfodUrl: options.debuginfodUrl.trim() }),
    ...(options.outputFile !== undefined && !options.outputFile.endsWith(".json") && !options.outputFile.endsWith(".md")
      ? { outputDir: options.outputFile }
      : {}),
  };
  return createPerfAnalyzer({
    config,
    ...(runner === undefined ? {} : { runner }),
  });
}

function confirmDestructive(options: PerfTargetOptions, tool: string, outputMode: OutputMode): void {
  try {
    requireDestructiveConsent({
      tool,
      allowDestructive:
        options.allowDestructive === true || perfConfigCache.allowDestructive === true,
      confirmed: options.yes,
    });
  } catch (error) {
    writeError(error instanceof Error ? error.message : String(error), outputMode);
    if (error instanceof PerfError) {
      for (const suggestion of error.suggestions) {
        writeMessage(`  suggestion: ${suggestion}`, outputMode);
      }
    }
    process.exit(4);
  }
}

function handleFailure(error: unknown, outputMode: OutputMode): void {
  const message = error instanceof Error ? error.message : String(error);
  writeError(`perf failed: ${message}`, outputMode);
  if (error instanceof PerfError) {
    for (const suggestion of error.suggestions) {
      writeMessage(`  suggestion: ${suggestion}`, outputMode);
    }
  }
  process.exit(exitCodeFor(error));
}

function outputModeOf(options: PerfTargetOptions, context: PerfCommandContext): OutputMode {
  return options.json === true ? "json" : context.getOutputMode();
}

function emitResult(label: string, value: unknown, outputMode: OutputMode): void {
  const payload = currentEnvelope
    ? wrapPerfResult(label, value)
    : value;
  if (outputMode === "json" || currentFormat === "json") {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  if (currentFormat === "md") {
    process.stdout.write(renderResultMarkdown(label, payload));
    return;
  }
  if (typeof payload === "string") {
    writeResult(label, payload, outputMode);
    return;
  }
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

/** Render a table honoring the active perf format (text / json / md) */
function emitTable(headers: string[], rows: string[][], outputMode: OutputMode): void {
  if (currentFormat === "md") {
    const lines = [
      `| ${headers.join(" | ")} |`,
      `| ${headers.map(() => "---").join(" | ")} |`,
      ...rows.map((row) => `| ${row.map((cell) => String(cell).replace(/\|/g, "\\|")).join(" | ")} |`),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }
  writeTable(headers, rows, outputMode);
}

/** Write rendered output to a file when --output-file is provided */
async function writeOutputFile(file: string | undefined, content: string): Promise<void> {
  if (file === undefined || file.trim() === "") {
    return;
  }
  const { writeFile, mkdir } = await import("node:fs/promises");
  const path = await import("node:path");
  const directory = path.dirname(file);
  if (directory !== ".") {
    await mkdir(directory, { recursive: true });
  }
  await writeFile(file, content, "utf8");
}

/** Whether the user supplied any explicit target flag */
function hasTargetFlag(options: PerfTargetOptions): boolean {
  return (
    options.pid !== undefined ||
    options.port !== undefined ||
    options.name !== undefined ||
    options.endpoint !== undefined ||
    options.jmx !== undefined ||
    options.remote !== undefined ||
    options.session !== undefined
  );
}

/** Extract the wrapped command for launch-style capabilities */
function requireWrappedCommand(capability: string, options: PerfTargetOptions): string[] {
  if (options.command === undefined || options.command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Capability '${capability}' requires --command <command...>`,
      ["Pass the command to wrap, e.g. --command python app.py."],
    );
  }
  return options.command;
}

/** Register the `dap perf` command group on the CLI program */
export function registerPerfCommands(
  program: Command,
  context: PerfCommandContext,
): void {
  const perf = program.command("perf").description("Performance analysis (prefer `run` with a capability; see `list`)");

  perf.addHelpText(
    "after",
    [
      "",
      "Getting started:",
      "  doctor                 Check tools, permissions, endpoints and config without sampling",
      "  probe                  Discover processes or resolve a target (for history use `runs list`)",
      "  list                   List sampling capabilities (for history use `runs list`)",
      "  run <capability>       Run one capability, e.g. `dap perf run cpu.profile --pid 3421`",
      "  diagnose               One-shot triage with verdict and next actions",
      "  watch                  Continuous sampling with alerts",
      "",
      "History and delivery:",
      "  runs / compare / trend  Stored runs, diffs and metric trends",
      "  report / bundle / gate  HTML reports, incident bundles and CI regression gates",
      "  artifacts              Local profiling artifacts (list / clean)",
    ].join("\n"),
  );

  const targetFlags = (command: Command): Command =>
    command
      .option("--pid <pid>", "Target process ID")
      .option("--port <port>", "Resolve target by listening port")
      .option("--name <pattern>", "Resolve target by process name")
      .option("--endpoint <url>", "Direct pprof / CDP endpoint URL")
      .option("--jmx <url>", "Remote JVM endpoint: service:jmx:rmi:///jndi/rmi://host:port/jmxrmi (JFR streaming), jstatd://host[:port]/vmid (GC), or <vmid>@host[:port]")
      .option("--jmx-user <user>", "JMX role with readwrite access for JFR control (or DEBUGGER_PERF_JMX_USER)")
      .option("--jmx-password <password>", "JMX password (or DEBUGGER_PERF_JMX_PASSWORD; never logged)")
      .option("--remote <endpoint>", "Remote endpoint (ssh://user@host[:port], jstatd://host/vmid, or host)")
      .option("--session <id>", "Use a debug session target")
      .option("--timeout <ms>", "Command timeout in milliseconds")
      .option("--json", "Output in JSON format")
      .option("--output-file <path>", "Write the report to a file")
      .option("--format <format>", "Output format: text, json, md or markdown")
      .option("--envelope", "Wrap the result in a versioned result envelope")
      .option("--yes", "Confirm destructive operations")
      .option("--allow-destructive", "Allow STW / dump operations")
      .option("--duration <ms>", "Sampling duration: 500ms, 5s, 2m or milliseconds")
      .option("--runtime <runtime>", "Runtime override: auto, rust, dotnet, ruby or php");

  perf.hook("preAction", async (_thisCommand, actionCommand) => {
    const opts = actionCommand.opts() as {
      json?: boolean;
      format?: string;
      envelope?: boolean;
    };
    currentFormat = formatFromOptions(opts);
    currentEnvelope = opts.envelope === true;
    await ensurePerfConfig();
  });

  // ─── Capability discovery ───────────────────────────────────────────────

  perf
    .command("list")
    .alias("capabilities")
    .description("List sampling capabilities for `run` (for history use `runs list`)")
    .option("--group <group>", "Filter by group: cpu, memory, thread, gc, trace, io, system, vm, diagnostics, language, tool")
    .option("--preferred", "Only show generic entries recommended first")
    .option("--runtime <runtime>", "Filter by runtime")
    .option("--json", "Output in JSON format")
    .option("--format <format>", "Output format: text, json, md or markdown")
    .option("--output-file <path>", "Write the listing to a file")
    .action(async (options: PerfTargetOptions & { preferred?: boolean }) => {
      try {
        const runtime = runtimeOf(options.runtime);
        const capabilities = filterPerfCapabilities({
          ...(options.group === undefined ? {} : { group: options.group }),
          ...(runtime === undefined ? {} : { runtime }),
          ...(options.preferred === true ? { preferredOnly: true } : {}),
        });
        const json = options.json === true || currentFormat === "json";
        const content = json
          ? `${JSON.stringify(capabilities, null, 2)}\n`
          : renderCapabilityListMarkdown(capabilities);
        process.stdout.write(content);
        await writeOutputFile(options.outputFile, content);
      } catch (error) {
        handleFailure(error, outputModeOf(options, context));
      }
    });

  perf
    .command("agent")
    .description("Emit the machine-readable capability manifest for AI agents (sampling capabilities, not run history)")
    .argument("[capability]", "Restrict the manifest to one capability")
    .option("--group <group>", "Filter by capability group")
    .option("--preferred", "Only include generic entries recommended first")
    .option("--runtime <runtime>", "Filter by runtime")
    .option("--json", "Output the manifest as JSON")
    .option("--format <format>", "Output format: json, md or markdown")
    .option("--output-file <path>", "Write the manifest to a file")
    .action(async (capability: string | undefined, options: PerfTargetOptions & { preferred?: boolean }) => {
      const outputMode = outputModeOf(options, context);
      try {
        let capabilities = filterPerfCapabilities({
          ...(options.group === undefined ? {} : { group: options.group }),
          ...(options.runtime === undefined ? {} : { runtime: runtimeOf(options.runtime) }),
          ...(options.preferred === true ? { preferredOnly: true } : {}),
        });
        if (capability !== undefined) {
          const entry = getPerfCapability(capability);
          if (entry === undefined) {
            throw new PerfError(
              PerfErrorCode.InvalidInput,
              `Unknown capability '${capability}'`,
              suggestPerfCapabilities(capability).map((name) => `Did you mean '${name}'?`),
            );
          }
          capabilities = [entry];
        }
        const manifest = buildAgentManifest(capabilities);
        const json = options.json === true || currentFormat === "json";
        const content = json
          ? `${JSON.stringify(manifest, null, 2)}\n`
          : renderAgentManifestMarkdown(manifest);
        process.stdout.write(content);
        await writeOutputFile(options.outputFile, content);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  targetFlags(
    perf
      .command("doctor")
      .description("Check tools, permissions, config and endpoints without sampling (preflight before `run`/`diagnose`)"),
  ).action(async (options: PerfTargetOptions) => {
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = hasTargetFlag(options)
        ? await resolveTarget(options, context)
        : undefined;
      const report = await runDoctor({
        config: analyzer.config,
        ...(target === undefined ? {} : { target }),
      });
      const json = outputMode === "json" || currentFormat === "json";
      const content = json
        ? `${JSON.stringify(currentEnvelope ? wrapPerfResult("doctor", report) : report, null, 2)}\n`
        : renderResultMarkdown("doctor", report);
      process.stdout.write(content);
      await writeOutputFile(options.outputFile, content);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  // ─── Canonical capability dispatcher ────────────────────────────────────

  const runCapability = async (
    capability: PerfCapability,
    options: PerfTargetOptions,
  ): Promise<unknown> => {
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
        const { runDiagnose } = await import("../perf/diagnostics/diagnose.js");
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
        const { resolveRuntimeProvider } = await import("../perf/index.js");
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
          format: currentFormat === "md" ? "markdown" : "json",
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
        const { renderFlamegraphSvg } = await import("../perf/output/visualize.js");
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
        const { saveSpeedscope } = await import("../perf/output/visualize.js");
        const content = await readFile(options.folded, "utf8");
        return saveSpeedscope(content, options.out === undefined ? {} : { outFile: options.out });
      }
      case "push.continuous": {
        const { readFile } = await import("node:fs/promises");
        const { pushFoldedStacks, pushPyroscope } = await import("../perf/continuous.js");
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
          [`Use the legacy command \`dap perf ${capability.legacy ?? capability.name}\`.`],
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
        confirmDestructive(options, capability.legacy ?? capability.name, outputMode);
      }
      const result = await runCapability(capability, options);
      const content = currentFormat === "md"
        ? renderResultMarkdown(capability.name, result)
        : `${JSON.stringify(currentEnvelope ? wrapPerfResult(capability.name, result) : result, null, 2)}\n`;
      process.stdout.write(content);
      await writeOutputFile(options.outputFile, content);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });

  // ─── Diagnosis, watch, history and delivery ─────────────────────────────

  const storeFor = (): RunStore =>
    new RunStore({ rootDir: perfConfigCache.storageDir ?? ".dap/perf" });

  targetFlags(
    perf
      .command("diagnose")
      .description("One-shot triage: cpu, memory, gc, hang, io or startup")
      .option("--scenario <scenario>", "auto, cpu-high, memory-leak, gc-pause, hang, io-slow or startup")
      .option("--save", "Store the run for later comparison")
      .option("--tag <tag>", "Tag for a stored run"),
  ).action(async (options: PerfTargetOptions & { save?: boolean; tag?: string }) => {
    const outputMode = outputModeOf(options, context);
    try {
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
      const json = outputMode === "json" || currentFormat === "json";
      const payload = currentEnvelope ? wrapPerfResult("diagnose", report) : report;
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
    const outputMode = outputModeOf(options, context);
    const controller = new AbortController();
    const onSigint = (): void => controller.abort();
    process.on("SIGINT", onSigint);
    try {
      const daemonClient = context.isDaemonMode() ? context.getDaemonClient() : null;
      const useDaemon = daemonClient !== null;
      let target: PerfTarget;
      let executor: import("../perf/watch.js").PerfWatchExecutor | undefined;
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
        const points: import("../perf/diagnostics/diagnose.js").TimelinePoint[] = [];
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
          onPoint: (point: import("../perf/diagnostics/diagnose.js").TimelinePoint) => {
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
        onPoint: (point: import("../perf/diagnostics/diagnose.js").TimelinePoint) => {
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

  const runs = perf.command("runs").description("List, show and remove stored perf runs");
  runs
    .command("list")
    .description("List stored runs")
    .option("--pid <pid>", "Filter by target PID")
    .option("--last <n>", "Number of runs to show")
    .option("--json", "Output in JSON format")
    .option("--format <format>", "Output format: text, json, md or markdown")
    .action(async (options: PerfTargetOptions) => {
      const outputMode = outputModeOf(options, context);
      try {
        const records = await storeFor().list({
          ...(options.pid === undefined ? {} : { pid: toInt(options.pid, 0) }),
          ...(options.last === undefined ? {} : { last: toInt(options.last, 20) }),
        });
        const json = outputMode === "json" || currentFormat === "json";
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
  runs
    .command("show")
    .description("Show a stored run and its report")
    .argument("<id>", "Run id, latest or latest~N")
    .option("--json", "Output in JSON format")
    .option("--format <format>", "Output format: text, json, md or markdown")
    .action(async (id: string, options: PerfTargetOptions) => {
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
  runs
    .command("rm")
    .description("Remove a stored run or runs older than a duration")
    .argument("[id]", "Run id")
    .option("--older-than <time>", "Remove runs older than this duration, e.g. 30d")
    .option("--json", "Output in JSON format")
    .action(async (id: string | undefined, options: PerfTargetOptions) => {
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
            "runs rm requires a run id or --older-than",
            ["Pass a run id or use --older-than 30d."],
          );
        }
        const removed = await store.remove(id);
        writeSuccess(removed ? `Removed ${id}` : `Run ${id} was not found`, outputMode);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  perf
    .command("compare")
    .description("Compare metrics between two stored runs or report files (for live heap growth use `run mem.diff`)")
    .argument("<baseline>", "Baseline run id, latest~N or report file")
    .argument("<current>", "Current run id, latest or report file")
    .option("--metrics <list>", "Comma list: cpu,rss,heap,gcPause,gcCount,threads", "cpu,rss,heap,gcPause,threads")
    .option("--json", "Output in JSON format")
    .option("--format <format>", "Output format: text, json, md or markdown")
    .action(async (baselineRef: string, currentRef: string, options: PerfTargetOptions & { metrics?: string }) => {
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
        const json = outputMode === "json" || currentFormat === "json";
        if (json) {
          process.stdout.write(`${JSON.stringify({ baseline: baselineRef, current: currentRef, rows, calibers }, null, 2)}\n`);
          return;
        }
        if (currentFormat === "md") {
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

  targetFlags(
    perf
      .command("trend")
      .description("Show metric trends across stored runs, grouped by runtime")
      .option("--metric <metric>", "cpu, rss, heap, gcPause, gcCount or threads", "rss")
      .option("--metrics <list>", "Comma list overriding --metric, e.g. rss,heap,gcPause")
      .option("--last <n>", "Number of runs to include", "20"),
  ).action(async (options: PerfTargetOptions & { metric?: string; metrics?: string; runtime?: string; last?: string }) => {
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
      const json = outputMode === "json" || currentFormat === "json";
      if (json) {
        emitResult("trend", result, outputMode);
        return;
      }
      if (currentFormat === "md") {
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

  perf
    .command("report")
    .description("Render a stored run or report file as HTML, Markdown or JSON (delivery; sampling stays in `run`)")
    .argument("<ref>", "Run id, latest, latest~N or report file")
    .option("--html", "Render a single-file HTML report")
    .option("--md", "Render Markdown")
    .option("--json", "Render JSON")
    .option("--out <path>", "Write the report to a file")
    .option("--format <format>", "Output format: json, md or markdown")
    .action(async (ref: string, options: PerfTargetOptions & { html?: boolean; md?: boolean }) => {
      const outputMode = outputModeOf(options, context);
      try {
        const store = storeFor();
        const report = await readReportRef(store, ref);
        const content = options.html === true
          ? renderHtmlReport(report)
          : options.md === true || outputMode === "text" && currentFormat === "md"
            ? renderResultMarkdown("report", report)
            : `${JSON.stringify(report, null, 2)}\n`;
        if (options.out !== undefined) {
          await writeOutputFile(options.out, content);
          writeSuccess(`Report written to ${options.out}`, outputMode);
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
    .option("--out <path>", "Bundle directory or .tar.gz path", "incident.tar.gz")
    .option("--include-artifacts", "Copy artifact files into the bundle")
    .option("--no-redact", "Disable credential and path redaction")
    .option("--json", "Output in JSON format")
    .action(async (ref: string, options: PerfTargetOptions & { out?: string; includeArtifacts?: boolean; redact?: boolean }) => {
      const outputMode = outputModeOf(options, context);
      try {
        const store = storeFor();
        const id = await store.resolveRef(ref);
        const result = await createBundle(store, id, {
          outPath: options.out ?? "incident.tar.gz",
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
        const json = outputMode === "json" || currentFormat === "json";
        const content = json
          ? `${JSON.stringify(result, null, 2)}\n`
          : renderResultMarkdown("gate", { findings: result.violations, metrics: result.metrics, pass: result.pass });
        process.stdout.write(content);
        if (!result.pass) {
          process.exitCode = 5;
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
      const outputMode = outputModeOf(options, context);
      try {
        const directory = options.dir ?? perfConfigCache.outputDir ?? ".";
        const entries = await listArtifacts(directory);
        const json = outputMode === "json" || currentFormat === "json";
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
      const outputMode = outputModeOf(options, context);
      try {
        const directory = options.dir ?? perfConfigCache.outputDir ?? ".";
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
      const { resolveRuntimeProvider } = await import("../perf/index.js");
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
        const baseline = JSON.parse(await readFile(options.baseline, "utf8")) as import("../perf/types.js").CpuProfile;
        const current = JSON.parse(await readFile(options.current, "utf8")) as import("../perf/types.js").CpuProfile;
        const { cpuDiff } = await import("../perf/compose/cpu-diff.js");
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
          const { SshCommandRunner, parseSshEndpoint } = await import("../perf/runners/ssh-runner.js");
          const runner = new SshCommandRunner(parseSshEndpoint(options.ssh));
          emitResult("exec", await runner.run(options.tool, args, { timeout }), outputMode);
          return;
        }
        const { getPerfTool } = await import("../perf/registry.js");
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
        const { renderFlamegraphSvg } = await import("../perf/output/visualize.js");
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
        const { saveSpeedscope } = await import("../perf/output/visualize.js");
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
        const { pushFoldedStacks, pushPyroscope } = await import("../perf/continuous.js");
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
