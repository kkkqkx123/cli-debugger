#!/usr/bin/env node

/**
 * CLI debugger entry point.
 *
 * Assembles the commander program, wires command groups and routes daemon
 * options. Command bodies live under ./commands and share ./context.
 */

import process from "node:process";
import "../protocol/index.js";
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
import { writeError } from "./formatter.js";
import { registerBreakpointCommands } from "./commands/breakpoints.js";
import { registerDaemonCommands } from "./commands/daemon.js";
import { registerExecutionCommands } from "./commands/execution.js";
import { registerInspectionCommands } from "./commands/inspection.js";
import { registerPerfCommands } from "./commands/perf/index.js";
import { registerSessionCommands } from "./commands/session.js";

// ─── Program Setup ───────────────────────────────────────────────────────────

const program = new Command();

program
  .name("dap")
  .description("Multi-language debugging CLI")
  .version("0.1.0")
  .option("--json", "Output in JSON format")
  .option("--context-lines <number>", "Number of source context lines", "5")
  .option("--session <id>", "Session ID to use")
  .option("--daemon", "Route all commands through the persistent debug daemon")
  .option("--socket <path>", "Daemon socket path (implies --daemon for session commands)")
  .option("--project <name>", "Use a project-scoped daemon socket")
  .option("--auto-start", "Start the daemon automatically when --daemon cannot connect")
  .hook("preAction", async (thisCommand, actionCommand) => {
    const opts = thisCommand.optsWithGlobals() as Record<string, unknown>;
    context.outputMode = opts["json"] ? "json" : "text";
    context.contextLines = parseInt((opts["contextLines"] as string) ?? "5", 10) || 5;
    const sessionId = opts["session"] as string | undefined;

    const socket = opts["socket"] as string | undefined;
    const project = opts["project"] as string | undefined;
    if (socket) {
      context.daemonSocketPath = resolveSocketPath(socket);
    } else if (project) {
      try {
        context.daemonSocketPath = resolveProjectSocketPath(project);
      } catch (err) {
        writeError(
          `Invalid project name: ${err instanceof Error ? err.message : String(err)}`,
          context.outputMode,
        );
        process.exit(1);
      }
    }

    context.daemonMode = Boolean(opts["daemon"]) || Boolean(socket) || Boolean(project);
    const actionName = actionCommand?.name() ?? "";
    const parentName = actionCommand?.parent?.name() ?? "";
    if (!context.daemonMode || actionName === "daemon" || parentName === "daemon") return;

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
    if (actionName === "debug" || actionName === "sessions") return;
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


// ─── Command Groups ──────────────────────────────────────────────────────────

registerSessionCommands(program);
registerExecutionCommands(program);
registerBreakpointCommands(program);
registerInspectionCommands(program);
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
    writeError(
      `Unexpected error: ${err instanceof Error ? err.message : String(err)}`,
      "text",
    );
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
