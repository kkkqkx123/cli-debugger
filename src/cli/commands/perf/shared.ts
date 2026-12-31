/**
 * dap perf — performance analysis command group
 *
 * Resolves targets via --pid / --port / --name / --endpoint / --jmx /
 * --session, runs the matching PerfAnalyzer workflow and prints text or
 * JSON. High-risk commands need both allowDestructive config (or
 * --allow-destructive) and explicit --yes.
 */

import type { Command } from "commander";
import { SessionManager } from "../../../session/manager.js";
import type { OutputMode } from "../../../session/manager.js";
import type { DaemonClient } from "../../../daemon/index.js";
import { DaemonCommands } from "../../../daemon/index.js";
import { createPerfAnalyzer } from "../../../perf/index.js";
import type { PerfAnalyzer } from "../../../perf/index.js";
import {
  filterPerfCapabilities,
  getPerfCapability,
  suggestPerfCapabilities,
} from "../../../perf/catalog/index.js";
import type { PerfCapability } from "../../../perf/catalog/index.js";
import {
  buildAgentManifest,
  renderAgentManifestMarkdown,
  renderCapabilityListMarkdown,
  renderResultMarkdown,
  renderTrendMarkdown,
} from "../../../perf/output/markdown/index.js";
import { wrapPerfResult } from "../../../perf/schema.js";
import { runDoctor } from "../../../perf/diagnostics/doctor.js";
import { runDiagnose } from "../../../perf/diagnostics/diagnose.js";
import { RunStore, readReportRef, readUnifiedMetrics } from "../../../perf/store/index.js";
import {
  checkWatchPointAlerts,
  decideWatchPresentation,
  formatWatchStatusLine,
  normalizeWatchSignals,
  renderWatchSparkline,
  watchPointValue,
  watchTuiFallbackHint,
} from "../../../perf/observe/watch.js";
import { runWatch } from "../../../perf/observe/watch.js";
import { renderHtmlReport } from "../../../perf/output/html.js";
import { createBundle } from "../../../perf/output/bundle.js";
import {
  caliberNoteFor,
  computeUnifiedTrendStats,
  evaluateGate,
  extractUnifiedMetrics,
  formatMetricValue,
  parseThreshold,
} from "../../../perf/gate/index.js";
import type { TrendMetricName, UnifiedMetric } from "../../../perf/gate/index.js";
import { listArtifacts, cleanArtifacts } from "../../../perf/store/artifacts.js";
import type { PerfConfig } from "../../../types/config.js";
import { DaemonCommandRunner } from "../../../perf/runners/daemon-runner.js";
import { SshCommandRunner, parseSshEndpoint } from "../../../perf/runners/ssh-runner.js";
import type { ExternalCommandRunner } from "../../../perf/runners/runner.js";
import { TargetResolver } from "../../../perf/target/index.js";
import { PerfError, PerfErrorCode } from "../../../perf/errors.js";
import { requireDestructiveConsent } from "../../../perf/security.js";
import type { PerfTarget } from "../../../perf/types/index.js";
import type { DispatchOptions } from "../../../perf/dispatch.js";
import { validateTargetSelection } from "./options.js";
import { writeError, writeMessage, writeResult, writeSuccess, writeTable } from "../../formatter.js";
import { renderMarkdownTable } from "../../../format-core/table.js";

/** Shared target options for every perf subcommand */
export interface PerfTargetOptions {
  pid?: string;
  port?: string;
  name?: string;
  endpoint?: string;
  jmx?: string;
  jmxUser?: string;
  jmxPassword?: string;
  jmxPasswordFile?: string;
  remote?: string;
  session?: string;
  json?: boolean;
  yes?: boolean;
  allowDestructive?: boolean;
  outputFile?: string;
  output?: string;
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
  appName?: string;
  scenario?: string;
  group?: string;
  last?: string;
  olderThan?: string;
  symbolize?: boolean;
  binary?: string;
  debuginfodUrl?: string;
  symbol?: string;
  scriptFormat?: string;
  tracer?: string;
}

export interface PerfCommandContext {
  sessionManager: SessionManager;
  getOutputMode: () => OutputMode;
  isDaemonMode: () => boolean;
  getDaemonClient: () => DaemonClient | null;
}

export function exitCodeFor(error: unknown): number {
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

export function toInt(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Output format used by perf results */
export type PerfFormat = "text" | "json" | "md" | "html";

export const perfCommandState: { format: PerfFormat; envelope: boolean } = {
  format: "text",
  envelope: false,
};

/** Cache the PerfConfig loaded from file / environment once per process */
export let perfConfigCache: Partial<PerfConfig> = {};
let perfConfigLoaded = false;

export async function ensurePerfConfig(): Promise<Partial<PerfConfig>> {
  if (perfConfigLoaded) {
    return perfConfigCache;
  }
  perfConfigLoaded = true;
  try {
    const { ConfigLoader } = await import("../../../sdk/config/loader.js");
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

export function formatFromOptions(options: { json?: boolean; format?: string }): PerfFormat {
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
  if (format === "html") {
    return "html";
  }
  return "text";
}

/** Parse durations such as 500ms, 5s, 2m or a plain millisecond number */
export function parseDurationMs(value: string | undefined, fallback: number): number {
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

/** Convert CLI perf options into the shared dispatcher's typed options */
export function toDispatchOptions(options: PerfTargetOptions, format: PerfFormat): DispatchOptions {
  const duration = (value?: string): number | undefined =>
    value === undefined || value.trim() === "" ? undefined : parseDurationMs(value, 0);
  const optInt = (value?: string): number | undefined => {
    if (value === undefined || value.trim() === "") {
      return undefined;
    }
    const parsed = parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const capture =
    options.capture === "cpu" ||
    options.capture === "memory" ||
    options.capture === "gc" ||
    options.capture === "system" ||
    options.capture === "full"
      ? options.capture
      : undefined;
  const event =
    options.event === "cpu" || options.event === "wall" || options.event === "alloc" || options.event === "lock"
      ? options.event
      : undefined;
  const mode =
    options.mode === "cpu" || options.mode === "wall" || options.mode === "object" ? options.mode : undefined;
  return {
    durationMs: duration(options.duration),
    intervalMs: optInt(options.interval),
    top: optInt(options.top),
    live: options.live,
    event,
    tool: options.tool,
    mode,
    cmd: options.cmd,
    onlyDeadlocks: options.onlyDeadlocks,
    samples: optInt(options.samples),
    log: options.log,
    settings: options.settings,
    jmxUser: options.jmxUser,
    jmxPassword: options.jmxPassword,
    capture,
    file: options.file,
    baselineFile: options.baselineFile,
    outputFile: options.outputFile,
    out: options.out,
    dir: options.dir,
    benchTime: options.benchTime,
    profiles: options.profiles,
    folded: options.folded,
    pprof: options.pprof,
    url: options.url,
    server: options.server,
    app: options.appName ?? options.app,
    command: options.command,
    symbolize: options.symbolize,
    binary: options.binary,
    debuginfodUrl: options.debuginfodUrl,
    symbol: options.symbol,
    scriptFormat:
      options.scriptFormat === "raw" || options.scriptFormat === "folded"
        ? options.scriptFormat
        : undefined,
    tracer:
      options.tracer === "function" || options.tracer === "function_graph"
        ? options.tracer
        : undefined,
    checkupFormat: format === "md" ? "markdown" : "json",
  };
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

export function runtimeOf(value: string | undefined): import("../../../perf/types/index.js").PerfRuntime | undefined {
  if (value === undefined || value === "" || value === "auto") {
    return undefined;
  }
  if ((PERF_RUNTIMES as readonly string[]).includes(value)) {
    return value as import("../../../perf/types/index.js").PerfRuntime;
  }
  throw new PerfError(
    PerfErrorCode.InvalidInput,
    `Unsupported runtime '${value}'`,
    [`Use one of: auto, ${PERF_RUNTIMES.join(", ")}.`],
  );
}

export async function resolveTarget(
  options: PerfTargetOptions,
  context: PerfCommandContext,
): Promise<PerfTarget> {
  validateTargetSelection(options as unknown as Record<string, unknown>);
  const resolver = new TargetResolver();
  const sessionId = options.session as string | undefined;
  const runtime = runtimeOf(options.runtime);

  if (options.jmx !== undefined) {
    return resolver.resolve({ jmxEndpoint: options.jmx });
  }
  if (options.remote !== undefined) {
    const { remoteTargetFromEndpoint } = await import("../../../perf/runners/remote.js");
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
      const { supportsPerf } = await import("../../../perf/capability.js");
      const client = session.client as unknown;
      if (supportsPerf(client)) {
        const hint = await (client as { resolvePerfTargetHint: () => Promise<import("../../../perf/types/index.js").PerfTargetHint | null> }).resolvePerfTargetHint();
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

export function createRunner(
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

export function createAnalyzer(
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

/**
 * Resolve JMX credentials before an action runs.
 *
 * Priority: DEBUGGER_PERF_JMX_PASSWORD > --jmx-password-file > --jmx-password.
 * Passing a password on the command line is still supported for compatibility
 * but produces a warning because it is visible in shell history and `ps`.
 */
export async function applyJmxCredentials(
  command: Command,
  options: { jmxPassword?: string; jmxPasswordFile?: string },
  outputMode: OutputMode,
): Promise<void> {
  const envPassword = process.env["DEBUGGER_PERF_JMX_PASSWORD"];
  if (envPassword !== undefined && envPassword !== "") {
    command.setOptionValue("jmxPassword", envPassword);
    return;
  }

  const file = options.jmxPasswordFile;
  if (file !== undefined && file.trim() !== "") {
    const { readFile } = await import("node:fs/promises");
    let content: string;
    try {
      content = await readFile(file.trim(), "utf8");
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Cannot read --jmx-password-file '${file}': ${
          error instanceof Error ? error.message : String(error)
        }`,
        ["Check that the file exists and is readable by the current user."],
      );
    }
    command.setOptionValue("jmxPassword", content.replace(/\r?\n$/, ""));
    return;
  }

  if (options.jmxPassword !== undefined && options.jmxPassword !== "") {
    writeMessage(
      "Warning: --jmx-password is visible in shell history and process lists. Prefer DEBUGGER_PERF_JMX_PASSWORD or --jmx-password-file.",
      outputMode,
    );
  }
}

export function confirmDestructive(options: PerfTargetOptions, tool: string, outputMode: OutputMode): void {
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

export function handleFailure(error: unknown, outputMode: OutputMode): void {
  const message = error instanceof Error ? error.message : String(error);
  const detail = error instanceof PerfError ? { type: error.type, code: error.code } : undefined;
  writeError(`perf failed: ${message}`, outputMode, detail);
  if (error instanceof PerfError) {
    for (const suggestion of error.suggestions) {
      writeMessage(`  suggestion: ${suggestion}`, outputMode);
    }
  }
  process.exit(exitCodeFor(error));
}

export function outputModeOf(options: PerfTargetOptions, context: PerfCommandContext): OutputMode {
  return options.json === true ? "json" : context.getOutputMode();
}

export function emitResult(label: string, value: unknown, outputMode: OutputMode): void {
  const payload = perfCommandState.envelope
    ? wrapPerfResult(label, value)
    : value;
  if (outputMode === "json" || perfCommandState.format === "json") {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  if (perfCommandState.format === "md") {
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
export function emitTable(headers: string[], rows: string[][], outputMode: OutputMode): void {
  if (perfCommandState.format === "md") {
    const escaped = rows.map((row) => row.map((cell) => String(cell).replace(/\|/g, "\\|")));
    process.stdout.write(`${renderMarkdownTable(headers, escaped).join("\n")}\n`);
    return;
  }
  writeTable(headers, rows, outputMode);
}

/** Resolve the report output path across `--output`, `--output-file` and `--out` */
export function resolveOutputPath(options: PerfTargetOptions): string | undefined {
  return options.output ?? options.outputFile ?? options.out;
}

/** Write rendered output to a file when an output path is provided */
export async function writeOutputFile(file: string | undefined, content: string): Promise<void> {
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
export function hasTargetFlag(options: PerfTargetOptions): boolean {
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
export function requireWrappedCommand(capability: string, options: PerfTargetOptions): string[] {
  if (options.command === undefined || options.command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Capability '${capability}' requires --command <command...>`,
      ["Pass the command to wrap, e.g. --command python app.py."],
    );
  }
  return options.command;
}

export { targetFlags } from "./meta.js";

export function storeFor(): RunStore {
  return new RunStore({ rootDir: perfConfigCache.storageDir ?? ".dap/perf" });
}


export {
  SessionManager,
  DaemonCommands,
  createPerfAnalyzer,
  filterPerfCapabilities,
  getPerfCapability,
  suggestPerfCapabilities,
  buildAgentManifest,
  renderAgentManifestMarkdown,
  renderCapabilityListMarkdown,
  renderResultMarkdown,
  renderTrendMarkdown,
  wrapPerfResult,
  runDoctor,
  runDiagnose,
  RunStore,
  readReportRef,
  readUnifiedMetrics,
  checkWatchPointAlerts,
  decideWatchPresentation,
  formatWatchStatusLine,
  normalizeWatchSignals,
  renderWatchSparkline,
  watchPointValue,
  watchTuiFallbackHint,
  runWatch,
  renderHtmlReport,
  createBundle,
  caliberNoteFor,
  computeUnifiedTrendStats,
  evaluateGate,
  extractUnifiedMetrics,
  formatMetricValue,
  parseThreshold,
  listArtifacts,
  cleanArtifacts,
  DaemonCommandRunner,
  SshCommandRunner,
  parseSshEndpoint,
  TargetResolver,
  PerfError,
  PerfErrorCode,
  requireDestructiveConsent,
  writeError,
  writeMessage,
  writeResult,
  writeSuccess,
  writeTable,
};
export type {
  DaemonClient,
  Command,
  OutputMode,
  PerfAnalyzer,
  PerfCapability,
  TrendMetricName,
  UnifiedMetric,
  PerfConfig,
  ExternalCommandRunner,
  PerfTarget,
};
