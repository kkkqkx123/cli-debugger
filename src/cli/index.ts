#!/usr/bin/env node

/**
 * CLI debugger entry point.
 *
 * Assembles the commander program, wires command groups and routes daemon
 * options. Command bodies live under ./commands and share ./context.
 */

import process from "node:process";
import { registerBuiltinProtocolsLazily } from "../protocol/lazy.js";
import { Command } from "commander";
import {
  DaemonClient,
  DaemonCommands,
  DaemonError,
  DaemonProtocolClient,
  remoteClientFactory,
  spawnDaemon,
} from "../daemon/index.js";
import type { RemoteSessionMeta } from "../daemon/index.js";
import { resolveProjectSocketPath, resolveSocketPath } from "../ipc/index.js";
import { context } from "./context.js";
import { PACKAGE_VERSION } from "../version.js";
import { setFormatControl, writeCliError, writeError } from "./formatter.js";
import type { ContextField } from "./formatter.js";
import { getDaemonBehavior } from "./command-meta.js";
import { mergeView, parseViewFlag } from "./view.js";
import type { ViewPreset } from "./view.js";
import type { ViewConfig } from "../types/config.js";
import { registerBreakpointCommands } from "./commands/breakpoints.js";
import { registerDaemonCommands } from "./commands/daemon.js";
import { registerExecutionCommands } from "./commands/execution.js";
import { registerInspectionCommands } from "./commands/inspection.js";
import { registerMetaCommands } from "./commands/meta.js";
import { registerPerfCommands } from "./commands/perf/index.js";
import { registerSessionCommands } from "./commands/session.js";

// ─── Program Setup ───────────────────────────────────────────────────────────

const program = new Command();

registerBuiltinProtocolsLazily();

program
  .name("dap")
  .description("Multi-language debugging CLI")
  .version(PACKAGE_VERSION)
  .option("--json", "Output in JSON format")
  .option("--context-lines <number>", "Number of source context lines", "5")
  .option("--no-color", "Disable ANSI colors (also honors NO_COLOR)")
  .option("--quiet", "Print a one-line summary instead of the full auto-context")
  .option("--view <preset>", "Auto-context view: minimal, default, full, or comma-separated fields")
  .option("--fields <list>", "Comma-separated context sections [deprecated: use --view]")
  .option("--stack-limit <number>", "Maximum stack frames shown in auto-context [deprecated: use --view]")
  .option("--locals-limit <number>", "Maximum variables shown in auto-context [deprecated: use --view]")
  .option("--threads-limit <number>", "Maximum threads shown in auto-context [deprecated: use --view]")
  .option("--source-limit <number>", "Maximum source context lines shown in auto-context [deprecated: use --view]")
  .option("--output-limit <number>", "Maximum program output lines shown in auto-context [deprecated: use --view]")
  .option("--max-value-length <number>", "Maximum length of a single variable value [deprecated: use --view]")
  .option("--max-array-preview <number>", "Maximum items shown in an array preview [deprecated: use --view]")
  .option("--no-redact", "Disable secret redaction in output")
  .option("--filter <pattern>", "Substring filter applied to locals, stack and threads [deprecated: use --view]")
  .option("--limit <number>", "Maximum table rows shown by list commands")
  .option("--session <id>", "Session ID to use")
  .option("--source-map <mapping>", "Remote to local path mapping (remote=local, repeatable)", collectSourceMaps, [])
  .option("--daemon", "Route all commands through the persistent debug daemon")
  .option("--socket <path>", "Daemon socket path (implies --daemon for session commands)")
  .option("--project <name>", "Use a project-scoped daemon socket")
  .option("--auto-start", "Start the daemon automatically when --daemon cannot connect")
  .hook("preAction", async (thisCommand, actionCommand) => {
    const opts = thisCommand.optsWithGlobals() as Record<string, unknown>;
    context.outputMode = opts["json"] ? "json" : "text";
    const noColor = opts["color"] === false;
    setFormatControl({ noColor, redact: opts["redact"] !== false });
    context.quiet = Boolean(opts["quiet"]);
    await applyViewOptions(thisCommand, opts);
    context.tableLimit = parseLimit(opts["limit"] as string | undefined);
    const rawMaps = opts["sourceMap"] as string[] | string | undefined;
    context.sourceMaps = Array.isArray(rawMaps) ? rawMaps : rawMaps === undefined ? [] : [rawMaps];
    const sessionId = opts["session"] as string | undefined;

    const socket = opts["socket"] as string | undefined;
    const project = opts["project"] as string | undefined;
    if (socket) {
      context.daemonSocketPath = resolveSocketPath(socket);
    } else if (project) {
      try {
        context.daemonSocketPath = resolveProjectSocketPath(project);
      } catch (err) {
        writeCliError(err, context.outputMode, "Invalid project name");
        process.exit(1);
      }
    }

    context.daemonMode = Boolean(opts["daemon"]) || Boolean(socket) || Boolean(project);
    const behavior = getDaemonBehavior(actionCommand);
    if (!context.daemonMode || behavior.exempt === true) return;

    try {
      context.daemonClient = await DaemonClient.connect(context.daemonSocketPath);
    } catch (err) {
      const autoStart =
        Boolean(opts["autoStart"]) ||
        process.env["CLI_DEBUGGER_AUTO_START"] === "1";
      const retryable =
        !(err instanceof DaemonError) ||
        (err.code !== "protocol_mismatch" && err.code !== "timeout");
      if (autoStart && retryable) {
        try {
          await spawnDaemon(context.daemonSocketPath);
          context.daemonClient = await DaemonClient.connect(context.daemonSocketPath);
        } catch (startErr) {
          writeError(
            `Cannot auto-start the debug daemon at ${context.daemonSocketPath}: ${
              startErr instanceof Error ? startErr.message : String(startErr)
            }`,
            context.outputMode,
          );
          process.exit(2);
        }
      } else {
        const detail =
          err instanceof Error ? ` (${err.message})` : "";
        writeError(
          `Cannot connect to debug daemon at ${context.daemonSocketPath}${detail}. Start it with: dap daemon start`,
          context.outputMode,
        );
        process.exit(2);
      }
    }
    context.sessionManager.setClientFactory(remoteClientFactory(context.daemonClient));

    // Attach to a persistent daemon session so single commands
    // (threads/step/break/...) can operate on it across CLI processes.
    if (behavior.skipAttach === true) return;
    try {
      const meta = (await context.daemonClient.request(
        DaemonCommands.attach,
        sessionId ? { sessionId } : {},
      )) as RemoteSessionMeta;
      context.sessionManager.registerSession(
        new DaemonProtocolClient(context.daemonClient, meta),
        meta.config ?? {
          protocol: meta.protocol,
          host: meta.host ?? "daemon",
          port: meta.port ?? 0,
          timeout: 30000,
        },
        meta.sessionId,
        {
          activeThreadId: meta.activeThreadId,
          activeFrameIndex: meta.activeFrameIndex,
        },
      );
    } catch {
      if (sessionId) {
        writeError(
          `Session '${sessionId}' not found on daemon at ${context.daemonSocketPath}`,
          context.outputMode,
        );
        process.exit(1);
      }
      // No session to attach — command handlers surface it themselves.
    }
  });


/** Collect repeatable remote=local mappings */
function collectSourceMaps(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** Parse a non-negative integer limit flag; invalid input yields undefined */
function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.floor(parsed);
}

const KNOWN_FIELDS: ContextField[] = [
  "thread",
  "location",
  "source",
  "locals",
  "stack",
  "output",
  "threads",
  "breakpoints",
];

/** Parse a comma-separated field list; unknown names are ignored */
function parseFields(raw: string | undefined): ContextField[] | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const fields = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part): part is ContextField =>
      (KNOWN_FIELDS as string[]).includes(part),
    );
  return fields.length > 0 ? fields : undefined;
}

/** Auto-context flags retained for compatibility after `--view` was added */
const DEPRECATED_VIEW_FLAGS: Array<[string, string]> = [
  ["fields", "--fields"],
  ["stackLimit", "--stack-limit"],
  ["localsLimit", "--locals-limit"],
  ["threadsLimit", "--threads-limit"],
  ["sourceLimit", "--source-limit"],
  ["outputLimit", "--output-limit"],
  ["maxValueLength", "--max-value-length"],
  ["maxArrayPreview", "--max-array-preview"],
  ["filter", "--filter"],
];

/** Load the `[view]` config section; any failure falls back to empty defaults */
async function loadViewConfig(): Promise<ViewConfig> {
  try {
    const { ConfigLoader } = await import("../sdk/config/loader.js");
    const appConfig = await new ConfigLoader().load();
    return appConfig.view ?? {};
  } catch {
    return {};
  }
}

/** Resolve view knobs by priority: `[view]` config < `--view` preset < old flags */
async function applyViewOptions(command: Command, opts: Record<string, unknown>): Promise<void> {
  const isCli = (name: string): boolean => command.getOptionValueSource(name) === "cli";
  const explicit: ViewPreset = {};
  const usedDeprecated: string[] = [];

  for (const [key, flag] of DEPRECATED_VIEW_FLAGS) {
    if (!isCli(key)) continue;
    usedDeprecated.push(flag);
    const raw = opts[key] as string | undefined;
    if (key === "fields") {
      explicit.fields = parseFields(raw);
    } else if (key === "filter") {
      explicit.filter = raw !== undefined && raw !== "" ? raw : undefined;
    } else {
      (explicit as Record<string, unknown>)[key] = parseLimit(raw);
    }
  }

  if (usedDeprecated.length > 0) {
    process.stderr.write(
      `Warning: ${usedDeprecated.join(", ")} are deprecated; use --view <preset> or the [view] config section.\n`,
    );
  }

  let preset: ViewPreset | undefined;
  try {
    preset = parseViewFlag(opts["view"] as string | undefined);
  } catch (err) {
    writeCliError(err, context.outputMode);
    process.exit(1);
  }

  const fileView = await loadViewConfig();
  const filePreset: ViewPreset = {
    fields: fileView.fields,
    stackLimit: fileView.stackLimit,
    localsLimit: fileView.localsLimit,
    threadsLimit: fileView.threadsLimit,
    sourceLimit: fileView.sourceLimit,
    outputLimit: fileView.outputLimit,
    maxValueLength: fileView.maxValueLength,
    maxArrayPreview: fileView.maxArrayPreview,
    filter: fileView.filter,
  };
  const merged = mergeView(filePreset, preset, explicit);

  context.fields = merged.fields;
  context.stackLimit = merged.stackLimit;
  context.localsLimit = merged.localsLimit;
  context.threadsLimit = merged.threadsLimit;
  context.sourceLimit = merged.sourceLimit;
  context.outputLimit = merged.outputLimit;
  context.maxValueLength = merged.maxValueLength;
  context.maxArrayPreview = merged.maxArrayPreview;
  context.filterPattern = merged.filter;
  context.tablePattern = merged.filter;

  const explicitLines = isCli("contextLines")
    ? parseInt((opts["contextLines"] as string) ?? "5", 10) || 5
    : undefined;
  context.contextLines = explicitLines ?? fileView.lines ?? 5;
}

// ─── Command Groups ──────────────────────────────────────────────────────────

registerSessionCommands(program);
registerExecutionCommands(program);
registerBreakpointCommands(program);
registerInspectionCommands(program);
registerMetaCommands(program);
registerDaemonCommands(program);

// ─── perf - Performance analysis ────────────────────────────────────────────

registerPerfCommands(program, {
  sessionManager: context.sessionManager,
  getOutputMode: () => context.outputMode,
  isDaemonMode: () => context.daemonMode,
  getDaemonClient: () => context.daemonClient,
});

/**
 * Run the CLI with the given arguments.
 */
export async function runCli(argv: string[] = process.argv): Promise<void> {
  try {
    await program.parseAsync(argv);
  } catch (err) {
    writeCliError(err, "text", "Unexpected error");
    process.exit(1);
  } finally {
    // Daemon mode: sessions live in the daemon process — keep them running.
    if (context.daemonClient) {
      context.daemonClient.close();
    } else {
      await context.sessionManager.closeAllSessions();
    }
  }
}

// Allow direct execution (shebang). Normalize Windows separators so the
// npm shim invoking dist/cli/index.js is detected.
const entryPath = (process.argv[1] ?? "").replace(/[\\/]/g, "/");
const entryName = entryPath.split("/").pop() ?? "";
const isDirectRun =
  entryPath.endsWith("cli/index.ts") ||
  entryPath.endsWith("cli/index.js") ||
  entryName === "dap";
if (isDirectRun) {
  runCli();
}
