#!/usr/bin/env node

/**
 * CLI-Debugger - Main CLI entry point
 *
 * Commander-based CLI for multi-language debugging.
 * Supports auto-context mode (every command returns full context).
 */

import process from "node:process";
import fs from "node:fs";
import "../protocol/index.js";
import { Command } from "commander";
import { SessionManager } from "../session/manager.js";
import type { OutputMode } from "../session/manager.js";
import type { AutoContext } from "../session/manager.js";
import type { SessionInfo } from "../session/manager.js";
import type { DebugConfig } from "../types/config.js";
import type { BreakpointInfo } from "../types/debug.js";
import { detectProtocol } from "../sdk/config/index.js";
import { readSourceContext } from "../sdk/query/index.js";
import {
  DaemonClient,
  DaemonError,
  remoteClientFactory,
  spawnDaemon,
} from "../daemon/index.js";
import { DaemonProtocolClient } from "../daemon/index.js";
import type { RemoteSessionMeta } from "../daemon/index.js";
import { DaemonCommands } from "../daemon/index.js";
import { STOP_EVENT_TYPES } from "../daemon/index.js";
import {
  resolveProjectSocketPath,
  resolveSocketPath,
  resolveTokenPath,
} from "../ipc/index.js";
import {
  writeContext,
  writeMessage,
  writeError,
  writeSuccess,
  writeResult,
  writeTable,
} from "./formatter.js";
import { registerPerfCommands } from "./perf.js";

// ─── Global State ────────────────────────────────────────────────────────────

const sessionManager = new SessionManager();
let outputMode: OutputMode = "text";
let contextLines = 5;
let daemonMode = false;
let daemonClient: DaemonClient | null = null;
let daemonSocketPath = resolveSocketPath();

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function waitForFileRemoval(filePath: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!fs.existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function resolveDaemonSocket(options: {
  socket?: string;
  project?: string;
}): string {
  if (options.socket) return resolveSocketPath(options.socket);
  if (options.project) return resolveProjectSocketPath(options.project);
  return resolveSocketPath(daemonSocketPath);
}

function formatOutputData(data: unknown): string[] {
  if (typeof data === "string") return [data];
  if (Array.isArray(data)) return data.map((item) => String(item));
  if (typeof data === "object" && data !== null) {
    const nested = (data as { data?: unknown }).data;
    if (typeof nested === "string") return [nested];
    if (Array.isArray(nested)) return nested.map((item) => String(item));
  }
  return [String(data)];
}

/**
 * Get the current client or exit with error
 */
function requireClient(): NonNullable<ReturnType<typeof sessionManager.getCurrentClient>> {
  const client = sessionManager.getCurrentClient();
  if (!client) {
    writeError("No active debug session. Use `dap debug <protocol>` first.", outputMode);
    process.exit(1);
  }
  return client;
}

/**
 * Load session state (active thread / frame). Daemon mode reads the
 * daemon-side persistent state so it survives across CLI processes.
 */
async function loadSessionState(): Promise<{
  activeThreadId?: string;
  activeFrameIndex: number;
}> {
  if (daemonMode && daemonClient) {
    try {
      return (await daemonClient.request(
        DaemonCommands.state,
        {},
        sessionManager.getCurrentSessionId(),
      )) as {
        activeThreadId?: string;
        activeFrameIndex: number;
      };
    } catch {
      // No session yet — fall through to local defaults
    }
  }
  return {
    activeThreadId: sessionManager.getActiveThread(),
    activeFrameIndex: sessionManager.getActiveFrameIndex(),
  };
}

/**
 * Persist session state locally and, in daemon mode, on the daemon side.
 */
async function saveSessionState(
  patch: { activeThreadId?: string; activeFrameIndex?: number },
): Promise<void> {
  if (patch.activeThreadId !== undefined) {
    sessionManager.setActiveThread(patch.activeThreadId);
  }
  if (patch.activeFrameIndex !== undefined) {
    sessionManager.setActiveFrameIndex(patch.activeFrameIndex);
  }
  if (daemonMode && daemonClient) {
    try {
      await daemonClient.request(
        DaemonCommands.state,
        patch,
        sessionManager.getCurrentSessionId(),
      );
    } catch {
      // State persistence is best-effort
    }
  }
}

/**
 * Get the active thread ID or the first available one
 */
async function resolveThreadId(threadId?: string): Promise<string> {
  if (threadId) {
    await saveSessionState({ activeThreadId: threadId });
    return threadId;
  }

  const state = await loadSessionState();
  if (state.activeThreadId) return state.activeThreadId;

  const client = requireClient();
  const threads = await client.threads();
  if (threads.length === 0) {
    writeError("No threads available", outputMode);
    process.exit(1);
  }

  const first = threads[0];
  if (first) {
    await saveSessionState({ activeThreadId: first.id });
    return first.id;
  }

  writeError("No threads available", outputMode);
  process.exit(1);
}

async function buildAutoContext(
  threadId?: string,
  options?: { includeSource?: boolean; includeLocals?: boolean; includeStack?: boolean },
): Promise<AutoContext> {
  const client = requireClient();
  const ctx: AutoContext = {};

  const state = await loadSessionState();
  const tid = threadId ?? state.activeThreadId;
  const opts = {
    includeSource: true,
    includeLocals: true,
    includeStack: true,
    ...options,
  };

  try {
    // Threads list
    const threads = await client.threads();
    ctx.threads = threads;

    // Current thread info
    if (tid) {
      const currentThread = threads.find((t) => t.id === tid);
      if (currentThread) {
        ctx.thread = currentThread;
      }

      // Stack frames
      if (opts.includeStack) {
        const frames = await client.stack(tid);
        ctx.stack = frames;

        // Location from the active frame (frame selection affects locals and context)
        const topFrame = frames[state.activeFrameIndex] ?? frames[0];
        if (topFrame) {
          ctx.location = {
            file: topFrame.location,
            line: topFrame.line,
            method: topFrame.method,
          };

          // Source context (uses shared SDK utility)
          if (opts.includeSource && topFrame.location !== "<unknown>") {
            ctx.sourceContext = await readSourceContext(
              topFrame.location,
              topFrame.line,
              contextLines,
            );
          }

          // Locals
          if (opts.includeLocals) {
            ctx.locals = await client.locals(tid, state.activeFrameIndex);
          }
        }
      }
    }
  } catch {
    // Partial context is fine
  }

  return ctx;
}

/**
 * After a mutation command, output auto-context
 */
async function emitAutoContext(threadId?: string): Promise<void> {
  const ctx = await buildAutoContext(threadId);
  writeContext(ctx, outputMode);
}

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
    outputMode = opts["json"] ? "json" : "text";
    contextLines = parseInt((opts["contextLines"] as string) ?? "5", 10) || 5;
    const sessionId = opts["session"] as string | undefined;

    const socket = opts["socket"] as string | undefined;
    const project = opts["project"] as string | undefined;
    if (socket) {
      daemonSocketPath = resolveSocketPath(socket);
    } else if (project) {
      try {
        daemonSocketPath = resolveProjectSocketPath(project);
      } catch (err) {
        writeError(
          `Invalid project name: ${err instanceof Error ? err.message : String(err)}`,
          outputMode,
        );
        process.exit(1);
      }
    }

    daemonMode = Boolean(opts["daemon"]) || Boolean(socket) || Boolean(project);
    const actionName = actionCommand?.name() ?? "";
    const parentName = actionCommand?.parent?.name() ?? "";
    if (!daemonMode || actionName === "daemon" || parentName === "daemon") return;

    try {
      daemonClient = await DaemonClient.connect(daemonSocketPath);
    } catch (err) {
      const autoStart =
        Boolean(opts["autoStart"]) ||
        process.env["CLI_DEBUGGER_AUTO_START"] === "1";
      const retryable =
        !(err instanceof DaemonError) ||
        (err.code !== "protocol_mismatch" && err.code !== "timeout");
      if (autoStart && retryable) {
        try {
          await spawnDaemon(daemonSocketPath);
          daemonClient = await DaemonClient.connect(daemonSocketPath);
        } catch (startErr) {
          writeError(
            `Cannot auto-start the debug daemon at ${daemonSocketPath}: ${
              startErr instanceof Error ? startErr.message : String(startErr)
            }`,
            outputMode,
          );
          process.exit(2);
        }
      } else {
        const detail =
          err instanceof Error ? ` (${err.message})` : "";
        writeError(
          `Cannot connect to debug daemon at ${daemonSocketPath}${detail}. Start it with: dap daemon start`,
          outputMode,
        );
        process.exit(2);
      }
    }
    sessionManager.setClientFactory(remoteClientFactory(daemonClient));

    // Attach to a persistent daemon session so single commands
    // (threads/step/break/...) can operate on it across CLI processes.
    if (actionName === "debug" || actionName === "sessions") return;
    try {
      const meta = (await daemonClient.request(
        DaemonCommands.attach,
        sessionId ? { sessionId } : {},
      )) as RemoteSessionMeta;
      sessionManager.registerSession(
        new DaemonProtocolClient(daemonClient, meta),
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
          `Session '${sessionId}' not found on daemon at ${daemonSocketPath}`,
          outputMode,
        );
        process.exit(1);
      }
      // No session to attach — command handlers surface it themselves.
    }
  });

// ─── debug - Start a debug session ──────────────────────────────────────────

program
  .command("debug")
  .description("Start a new debug session")
  .argument("[protocol]", "Debug protocol (dlv, jdwp, lldb, py-debug, js-debug) - auto-detected if not specified based on program extension")
  .option("-H, --host <host>", "Debug adapter host", "127.0.0.1")
  .option("-p, --port <port>", "Debug adapter port", "5005")
  .option("-t, --timeout <ms>", "Connection timeout", "30000")
  .option("-e, --break-on-exception", "Set breakpoint on exception")
  .option("--program <path>", "Program/binary path to debug (launched by the daemon)")
  .option("--launch-command <cmd>", "Custom target/adapter launch command")
  .option("--no-launch", "Attach without launching a target")
  .option("--attach <host:port>", "Remote attach to existing debug adapter")
  .option("--pid <pid>", "Attach to running process by PID (requires lldb/dlv)")
  .argument("[args...]", "Program arguments (passed after --)")
  .action(async (protocol: string | undefined, args: string[], options: { host: string; port: string; timeout: string; breakOnException?: boolean; program?: string; launchCommand?: string; launch?: boolean; attach?: string; pid?: string }, command: Command) => {
    try {
      const programArgs = args ?? [];

      // Detect protocol from program path if not specified
      let resolvedProtocol = protocol;
      if (!resolvedProtocol && options.program) {
        resolvedProtocol = detectProtocol(options.program);
        writeMessage(`Auto-detected protocol: ${resolvedProtocol}`, outputMode);
      }
      if (!resolvedProtocol) {
        writeError("Protocol is required. Specify it or use --program for auto-detection.", outputMode);
        process.exit(1);
      }

      // Handle --attach option (format: host:port)
      if (options.attach) {
        const match = options.attach.match(/^(.+):(\d+)$/);
        const host = match?.[1];
        const port = match?.[2];
        if (host !== undefined && port !== undefined) {
          options.host = host;
          options.port = port;
          writeMessage(`Remote attach mode: connecting to ${options.attach}`, outputMode);
        } else {
          writeError("Invalid --attach format. Use host:port (e.g., 192.168.1.100:5005)", outputMode);
          process.exit(1);
        }
      }

      const protocolDefaultPorts: Record<string, number> = {
        jdwp: 5005,
        dlv: 2345,
        lldb: 12345,
        "py-debug": 5678,
        debugpy: 5678,
        "js-debug": 9229,
      };
      const protocolDefaultPort = protocolDefaultPorts[resolvedProtocol] ?? 5005;
      const portSource = command.getOptionValueSource("port");
      const resolvedPort =
        options.attach || portSource === "cli"
          ? parseInt(options.port, 10) || protocolDefaultPort
          : protocolDefaultPort;

      const config: Record<string, unknown> = {
        protocol: resolvedProtocol,
        host: options.host,
        port: resolvedPort,
        timeout: parseInt(options.timeout, 10) || 30000,
      };

      // Handle --pid option
      if (options.pid) {
        const pid = parseInt(options.pid, 10);
        if (isNaN(pid) || pid <= 0) {
          writeError("Invalid PID value", outputMode);
          process.exit(1);
        }
        config["attachPid"] = pid;
        if (resolvedProtocol === "lldb") {
          config["target"] = options.program ?? "";
        }
        writeMessage(`Attach to PID mode: ${pid}`, outputMode);
      }

      // For LLDB, pass program as target (the bridge owns launch)
      if (resolvedProtocol === "lldb" && options.program && !options.pid) {
        config["target"] = options.program;
      }

      if (options.program) config["program"] = options.program;
      if (programArgs.length > 0) config["launchArgs"] = programArgs;
      if (options.launchCommand) config["launchCommand"] = options.launchCommand;
      config["launch"] = options.launch !== false && !options.attach && !options.pid;

      const sessionId = await sessionManager.createSession(config as DebugConfig);
      const targetInfo = options.program ?? `${config["host"]}:${config["port"]}`;
      writeSuccess(`Debug session started: ${sessionId} (${resolvedProtocol}://${targetInfo})`, outputMode);

      if (programArgs.length > 0) {
        writeResult("Program Args", programArgs.join(" "), outputMode);
      }

      const client = sessionManager.getCurrentClient();
      if (client) {
        // Show version info
        try {
          const ver = await client.version();
          writeResult("Protocol Version", ver.protocolVersion, outputMode);
          writeResult("Runtime", `${ver.runtimeName} ${ver.runtimeVersion}`, outputMode);
        } catch {
          // Version info is optional
        }

        // Set exception breakpoint if requested
        if (options.breakOnException) {
          try {
            const bpId = await client.setBreakpoint("exception", undefined, "exception");
            writeSuccess(`Exception breakpoint set (${bpId})`, outputMode);
          } catch {
            writeMessage("Exception breakpoints not supported by this protocol", outputMode);
          }
        }
      }

      await emitAutoContext();
    } catch (err) {
      writeError(`Failed to start debug session: ${err instanceof Error ? err.message : String(err)}`, outputMode);
      process.exit(1);
    }
  });

// ─── stop - Stop a debug session ────────────────────────────────────────────

program
  .command("stop")
  .description("Stop the current debug session")
  .argument("[session-id]", "Session ID to stop (defaults to current)")
  .action(async (sessionId?: string) => {
    try {
      const sid = sessionId ?? sessionManager.getCurrentSessionId();
      if (!sid) {
        writeError("No active session to stop", outputMode);
        return;
      }
      if (daemonMode && daemonClient) {
        await daemonClient.request(DaemonCommands.stop, {}, sid);
        writeSuccess(`Session ${sid} stopped`, outputMode);
        return;
      }
      await sessionManager.closeSession(sid);
      writeSuccess(`Session ${sid} stopped`, outputMode);
    } catch (err) {
      writeError(`Failed to stop session: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── restart - Restart a debug session ──────────────────────────────────────

program
  .command("restart")
  .description("Restart the current debug session (preserves breakpoints)")
  .argument("[session-id]", "Session ID to restart (defaults to current)")
  .action(async (sessionId?: string) => {
    try {
      const session = sessionManager.getSession(sessionId);
      if (!session) {
        writeError("No active session to restart", outputMode);
        return;
      }

      const sid = sessionId ?? sessionManager.getCurrentSessionId() ?? "";
      const client = session.client;

      // Save breakpoints before restart
      let savedBreakpoints: BreakpointInfo[] = [];
      try {
        savedBreakpoints = await client.breakpoints();
      } catch {
        // Ignore
      }

      // Close old session
      await sessionManager.closeSession(sid);

      // Create new session with same config
      const newSessionId = await sessionManager.createSession(session.config);
      const newClient = sessionManager.getCurrentClient();

      // Restore breakpoints
      if (newClient && savedBreakpoints.length > 0) {
        for (const bp of savedBreakpoints) {
          try {
            await newClient.setBreakpoint(bp.location, bp.condition);
          } catch {
            // Ignore individual breakpoint restore failures
          }
        }
        writeMessage(`Restored ${savedBreakpoints.length} breakpoints`, outputMode);
      }

      writeSuccess(`Session restarted: ${sid} -> ${newSessionId}`, outputMode);
      await emitAutoContext();
    } catch (err) {
      writeError(`Failed to restart session: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── sessions - List sessions ───────────────────────────────────────────────

program
  .command("sessions")
  .description("List all active debug sessions")
  .action(async () => {
    try {
      if (daemonMode && daemonClient) {
        const status = (await daemonClient.status()) as {
          sessions?: SessionInfo[];
          currentSessionId?: string;
        };
        const sessions = status.sessions ?? [];
        if (sessions.length === 0) {
          writeMessage("No active sessions", outputMode);
          return;
        }
        const currentId = status.currentSessionId;
        writeTable(
          ["ID", "Protocol", "Target", "Status", "Thread"],
          sessions.map((s) => [
            s.id === currentId ? `${s.id} *` : s.id,
            s.protocol,
            s.target,
            s.status,
            s.activeThreadId ?? "-",
          ]),
          outputMode,
        );
        return;
      }

      const sessions = sessionManager.listSessions();
      if (sessions.length === 0) {
        writeMessage("No active sessions", outputMode);
        return;
      }

      const currentId = sessionManager.getCurrentSessionId();
      writeTable(
        ["ID", "Protocol", "Target", "Status", "Thread"],
        sessions.map((s) => [
          s.id === currentId ? `${s.id} *` : s.id,
          s.protocol,
          s.target,
          s.status,
          s.activeThreadId ?? "-",
        ]),
        outputMode,
      );
    } catch (err) {
      writeError(`List sessions failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── step - Step execution ──────────────────────────────────────────────────

program
  .command("step")
  .description("Step through code execution")
  .argument("[direction]", "Step direction: in, out, over (default: over)", "over")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .action(async (direction: string, threadId?: string) => {
    try {
      const client = requireClient();
      const tid = await resolveThreadId(threadId);

      switch (direction) {
        case "in":
          await client.stepInto(tid);
          break;
        case "out":
          await client.stepOut(tid);
          break;
        case "over":
        default:
          await client.stepOver(tid);
          break;
      }

      await emitAutoContext(tid);
    } catch (err) {
      writeError(`Step failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── continue - Continue execution ──────────────────────────────────────────

program
  .command("continue")
  .description("Continue execution")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .option("--to <location>", "Run to specified location (file:line)")
  .action(async (threadId: string | undefined, options: { to?: string }) => {
    try {
      const client = requireClient();
      const tid = await resolveThreadId(threadId);

      if (options.to) {
        // Set temporary breakpoint and continue
        const match = options.to.match(/^(.+):(\d+)$/);
        if (match) {
          const [, file, lineStr] = match;
          const sid = sessionManager.getCurrentSessionId();
          let baselineSeq: number | undefined;
          if (daemonMode && daemonClient) {
            try {
              baselineSeq = await daemonClient.latestSeq(sid);
            } catch {
              // Fall back to server-side watermarks
            }
          }
          const bpId = await client.setBreakpoint(`${file}:${lineStr}`);
          await client.resume(tid);
          writeMessage(`Running to ${options.to}...`, outputMode);

          let hitThreadId: string | undefined;
          try {
            if (daemonMode && daemonClient) {
              const hit = (await daemonClient.awaitStop(
                30000,
                sid,
                baselineSeq,
                baselineSeq === undefined ? "new" : "since",
              )) as {
                event: { threadId?: string };
              } | null;
              hitThreadId = hit?.event?.threadId;
            } else {
              const deadline = Date.now() + 30000;
              while (Date.now() < deadline) {
                const remaining = Math.max(deadline - Date.now(), 50);
                const event = await client.waitForEvent(remaining);
                if (event && STOP_EVENT_TYPES.includes(event.type)) {
                  hitThreadId = event.threadId;
                  break;
                }
              }
            }
          } finally {
            try {
              await client.removeBreakpoint(bpId);
            } catch {
              // Ignore
            }
          }

          if (hitThreadId) {
            await saveSessionState({ activeThreadId: hitThreadId });
          }
          await emitAutoContext(hitThreadId ?? tid);
        } else {
          writeError("Invalid --to format. Use file:line (e.g., src/main.ts:42)", outputMode);
          return;
        }
      } else {
        await client.resume(tid);
        await emitAutoContext(tid);
      }
    } catch (err) {
      writeError(`Continue failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── pause - Pause execution ────────────────────────────────────────────────

program
  .command("pause")
  .description("Pause a running program")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .action(async (threadId?: string) => {
    try {
      const client = requireClient();
      const tid = await resolveThreadId(threadId);
      await client.suspend(tid);
      writeSuccess("Program paused", outputMode);
      await emitAutoContext(tid);
    } catch (err) {
      writeError(`Pause failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── break - Breakpoint management ─────────────────────────────────────────

const breakCmd = program
  .command("break")
  .alias("b")
  .description("Manage breakpoints");

breakCmd
  .command("list")
  .alias("ls")
  .description("List all breakpoints")
  .action(async () => {
    try {
      const client = requireClient();
      const bps = await client.breakpoints();
      if (bps.length === 0) {
        writeMessage("No breakpoints set", outputMode);
        return;
      }
      writeTable(
        ["ID", "Location", "Enabled", "Hits", "Condition"],
        bps.map((bp) => [
          bp.id,
          bp.location,
          bp.enabled ? "Yes" : "No",
          String(bp.hitCount),
          bp.condition ?? "-",
        ]),
        outputMode,
      );
    } catch (err) {
      writeError(`List breakpoints failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

breakCmd
  .command("add")
  .description("Add a breakpoint")
  .argument("<location>", "Breakpoint location (file:line or file:line:condition; use 'exception' for exception breakpoints)")
  .option("--type <type>", "Breakpoint type: line, exception, method-entry, method-exit (default: line)", "line")
  .option("--condition <expr>", "Breakpoint condition (overrides the inline file:line:condition form)")
  .option("--hit-count <n>", "Stop on the Nth hit (supported by jdwp, dlv, lldb and DAP)")
  .action(async (location: string, options: { type?: string; condition?: string; hitCount?: string }) => {
    try {
      const client = requireClient();
      const bpType = (options.type ?? "line") as "line" | "exception" | "method-entry" | "method-exit";

      // Parse optional condition from location (file:line:condition)
      const parts = location.split(":");
      let fileLine: string;
      let condition: string | undefined;

      if (parts.length >= 3) {
        // file:line:condition
        fileLine = `${parts[0]}:${parts[1]}`;
        condition = parts.slice(2).join(":");
      } else {
        fileLine = location;
      }

      if (options.condition) {
        condition = options.condition;
      }

      let hitCount: number | undefined;
      if (options.hitCount !== undefined) {
        hitCount = parseInt(options.hitCount, 10);
        if (!Number.isFinite(hitCount) || hitCount <= 0) {
          writeError("--hit-count must be a positive integer", outputMode);
          return;
        }
      }

      const bpId = await client.setBreakpoint(fileLine, condition, bpType, hitCount);
      writeSuccess(
        `Breakpoint ${bpId} set at ${fileLine} (type: ${bpType}${
          hitCount ? `, hit count ${hitCount}` : ""
        })`,
        outputMode,
      );
      await emitAutoContext();
    } catch (err) {
      writeError(`Add breakpoint failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

breakCmd
  .command("remove")
  .alias("rm")
  .description("Remove a breakpoint")
  .argument("<id>", "Breakpoint ID to remove")
  .action(async (id: string) => {
    try {
      const client = requireClient();
      await client.removeBreakpoint(id);
      writeSuccess(`Breakpoint ${id} removed`, outputMode);
      await emitAutoContext();
    } catch (err) {
      writeError(`Remove breakpoint failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

breakCmd
  .command("clear")
  .description("Clear all breakpoints")
  .action(async () => {
    try {
      const client = requireClient();
      await client.clearBreakpoints();
      writeSuccess("All breakpoints cleared", outputMode);
      await emitAutoContext();
    } catch (err) {
      writeError(`Clear breakpoints failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

breakCmd
  .command("enable")
  .alias("on")
  .description("Enable a breakpoint")
  .argument("<id>", "Breakpoint ID to enable")
  .action(async (id: string) => {
    try {
      requireClient();
      await sessionManager.enableBreakpoint(id, sessionManager.getCurrentSessionId());
      writeSuccess(`Breakpoint ${id} enabled`, outputMode);
      await emitAutoContext();
    } catch (err) {
      writeError(`Enable breakpoint failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

breakCmd
  .command("disable")
  .alias("off")
  .description("Disable a breakpoint")
  .argument("<id>", "Breakpoint ID to disable")
  .action(async (id: string) => {
    try {
      requireClient();
      await sessionManager.disableBreakpoint(id, sessionManager.getCurrentSessionId());
      writeSuccess(`Breakpoint ${id} disabled`, outputMode);
      await emitAutoContext();
    } catch (err) {
      writeError(`Disable breakpoint failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── frame - Select the active stack frame ───────────────────────────────────

program
  .command("frame")
  .description("Select the active stack frame (index, up, or down)")
  .argument("<target>", "Frame index, or 'up'/'down' to move relative")
  .action(async (target: string) => {
    try {
      const client = requireClient();
      const state = await loadSessionState();
      const current = state.activeFrameIndex;
      if (!state.activeThreadId) {
        writeError("No active thread. Select a thread first.", outputMode);
        return;
      }
      const frames = await client.stack(state.activeThreadId);
      let index: number;
      if (target === "up") {
        index = current + 1;
      } else if (target === "down") {
        index = Math.max(0, current - 1);
      } else {
        index = parseInt(target, 10);
        if (isNaN(index) || index < 0) {
          writeError("Invalid frame target. Use an index >= 0, 'up' or 'down'.", outputMode);
          return;
        }
      }
      if (frames.length === 0 || index >= frames.length) {
        writeError(
          `Frame index ${index} is out of range (0-${Math.max(0, frames.length - 1)}).`,
          outputMode,
        );
        return;
      }
      await saveSessionState({ activeFrameIndex: index });
      writeSuccess(`Active frame: ${index}`, outputMode);
      await emitAutoContext();
    } catch (err) {
      writeError(`Frame switch failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── context - Show context ─────────────────────────────────────────────────

program
  .command("context")
  .alias("c")
  .description("Show current debug context")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .option("-l, --lines <number>", "Number of source context lines")
  .action(async (threadId?: string, options?: { lines?: string }) => {
    try {
      const client = requireClient();
      const state = await loadSessionState();
      const tid = threadId ?? state.activeThreadId;

      if (!tid) {
        writeError("No thread available. Start a debug session first.", outputMode);
        return;
      }

      const opts = { ...options };
      if (opts.lines) {
        contextLines = parseInt(opts.lines, 10) || 5;
      }

      const ctx = await buildAutoContext(tid, {
        includeSource: true,
        includeLocals: true,
        includeStack: true,
      });

      // Add breakpoints
      try {
        ctx.breakpoints = await client.breakpoints();
      } catch {
        // Ignore
      }

      writeContext(ctx, outputMode);
    } catch (err) {
      writeError(`Context failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── eval - Evaluate expression ─────────────────────────────────────────────

program
  .command("eval")
  .description("Evaluate an expression in the current context")
  .argument("<expression>", "Expression to evaluate")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .option("--frame <index>", "Stack frame index")
  .action(async (expression: string, threadId?: string, options?: { frame?: string }) => {
    try {
      const client = requireClient();
      const tid = await resolveThreadId(threadId);
      const frameIndex = options?.frame !== undefined
        ? parseInt(options.frame, 10) || 0
        : (await loadSessionState()).activeFrameIndex;

      // Try extended eval first
      const extClient = sessionManager.getExtendedClient();
      if (extClient && typeof extClient.eval === "function") {
        const result = await extClient.eval(expression, tid, frameIndex);
        if (result.error) {
          writeError(`Eval error: ${result.error}`, outputMode);
        } else {
          writeResult("Result", result.value, outputMode);
          if (result.type) {
            writeResult("Type", result.type, outputMode);
          }
        }
      } else {
        // Fallback: show locals
        writeMessage(`Expression evaluation not supported by this protocol. Showing locals:`, outputMode);
        try {
          const locals = await client.locals(tid, frameIndex);
          writeTable(
            ["Name", "Type", "Value"],
            locals.map((v) => [
              v.name,
              v.type,
              v.isNull ? "null" : String(v.value),
            ]),
            outputMode,
          );
        } catch {
          writeError("Cannot evaluate expression or read locals", outputMode);
        }
      }
    } catch (err) {
      writeError(`Eval failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── inspect - Inspect variable ─────────────────────────────────────────────

program
  .command("inspect")
  .description("Inspect a variable or object")
  .argument("<variable>", "Variable name to inspect")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .option("--depth <number>", "Inspection depth", "1")
  .option("--frame <index>", "Stack frame index")
  .action(async (variable: string, threadId?: string, options?: { depth?: string; frame?: string }) => {
    try {
      const client = requireClient();
      const tid = await resolveThreadId(threadId);
      const frameIndex = options?.frame !== undefined
        ? parseInt(options.frame, 10) || 0
        : (await loadSessionState()).activeFrameIndex;

      // Show locals and find the requested variable
      const locals = await client.locals(tid, frameIndex);
      const varInfo = locals.find((v) => v.name === variable);

      if (varInfo) {
        writeTable(
          ["Property", "Value"],
          [
            ["Name", varInfo.name],
            ["Type", varInfo.type],
            ["Value", varInfo.isNull ? "null" : String(varInfo.value)],
            ["Primitive", varInfo.isPrimitive ? "Yes" : "No"],
            ["Null", varInfo.isNull ? "Yes" : "No"],
          ],
          outputMode,
        );
      } else {
        writeError(`Variable '${variable}' not found in current scope`, outputMode);
        writeMessage("Available variables:", outputMode);
        writeTable(
          ["Name", "Type", "Value"],
          locals.map((v) => [v.name, v.type, v.isNull ? "null" : String(v.value)]),
          outputMode,
        );
      }
    } catch (err) {
      writeError(`Inspect failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── threads - List threads ─────────────────────────────────────────────────

program
  .command("threads")
  .description("List all threads")
  .action(async () => {
    try {
      const client = requireClient();
      const threads = await client.threads();
      if (threads.length === 0) {
        writeMessage("No threads", outputMode);
        return;
      }
      writeTable(
        ["ID", "Name", "State", "Suspended", "Priority", "Daemon"],
        threads.map((t) => [
          t.id,
          t.name,
          t.state,
          t.isSuspended ? "Yes" : "No",
          String(t.priority),
          t.isDaemon ? "Yes" : "No",
        ]),
        outputMode,
      );
    } catch (err) {
      writeError(`List threads failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── thread - Switch active thread ──────────────────────────────────────────

program
  .command("thread")
  .description("Switch to a specific thread")
  .argument("<id>", "Thread ID")
  .action(async (id: string) => {
    try {
      const client = requireClient();
      const threads = await client.threads();
      const thread = threads.find((t) => t.id === id);
      if (!thread) {
        writeError(`Thread ${id} not found`, outputMode);
        return;
      }
      await saveSessionState({ activeThreadId: id });
      writeSuccess(`Switched to thread ${id}: ${thread.name}`, outputMode);
      await emitAutoContext(id);
    } catch (err) {
      writeError(`Switch thread failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── daemon - Manage the persistent debug daemon ────────────────────────────

const daemonCmd = program
  .command("daemon")
  .description("Manage the persistent debug daemon");

daemonCmd
  .command("start")
  .description("Start the debug daemon (persists sessions across commands)")
  .option("--socket <path>", "Daemon socket path")
  .option("--project <name>", "Use a project-scoped daemon socket")
  .option("--idle-timeout <ms>", "Stop the daemon after this many idle milliseconds")
  .option("--no-auth", "Disable token authentication (testing only)")
  .action(async (options: { socket?: string; project?: string; idleTimeout?: string; auth?: boolean }) => {
    const noAuth = options.auth === false;
    try {
      const socketPath = resolveDaemonSocket(options);

      // Probe for an already-running daemon
      try {
        const probe = await DaemonClient.connect(socketPath, 2000);
        const pong = await probe.ping();
        probe.close();
        writeMessage(
          `Daemon already running (pid ${pong.pid}) on ${socketPath}`,
          outputMode,
        );
        return;
      } catch (err) {
        if (err instanceof DaemonError && err.code === "protocol_mismatch") {
          writeError(
            `${err.message} Run 'dap daemon stop --socket ${socketPath}' and start it again.`,
            outputMode,
          );
          return;
        }
        if (err instanceof DaemonError && err.code === "timeout") {
          writeError(
            `Daemon at ${socketPath} exists but is not responding. Stop it manually before starting a new one.`,
            outputMode,
          );
          return;
        }
        if (err instanceof DaemonError && err.code === "unauthorized") {
          writeError(
            `Daemon at ${socketPath} rejected authentication (token mismatch). Stop it and start again.`,
            outputMode,
          );
          return;
        }
        // Not running — proceed to spawn
      }

      const idleTimeout = parseInt(options.idleTimeout ?? "", 10);
      const result = await spawnDaemon(socketPath, {
        idleTimeoutMs:
          Number.isFinite(idleTimeout) && idleTimeout > 0
            ? idleTimeout
            : undefined,
        noAuth,
      });
      writeSuccess(
        `Daemon started (pid ${result.pid}) on ${socketPath}. Use --daemon on session commands to persist sessions.`,
        outputMode,
      );
      writeMessage(`Daemon log: ${result.logPath}`, outputMode);
      if (noAuth) {
        writeMessage(
          "Warning: token authentication is disabled (--no-auth). Any local process can talk to this daemon.",
          outputMode,
        );
      }
    } catch (err) {
      writeError(`Daemon start failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

daemonCmd
  .command("status")
  .description("Show daemon status (sessions, uptime, socket path)")
  .option("--socket <path>", "Daemon socket path")
  .option("--project <name>", "Use a project-scoped daemon socket")
  .action(async (options: { socket?: string; project?: string }) => {
    const socketPath = resolveDaemonSocket(options);
    try {
      const client = await DaemonClient.connect(socketPath, 2000);
      const status = (await client.status()) as {
        pid: number;
        uptimeMs: number;
        socketPath: string;
        sessions: Array<{ id: string; protocol: string; target: string }>;
        protocols?: string[];
        currentSessionId?: string;
        bufferedEvents?: Record<string, number>;
        droppedEvents?: number;
        pollErrors?: Record<string, number>;
        lastPollErrors?: Record<string, string>;
        sessionCapabilities?: Record<
          string,
          {
            output: boolean;
            launch: boolean;
            hitCount: boolean;
            eventMode: "push" | "poll";
          }
        >;
      };
      client.close();

      writeResult("Status", "running", outputMode);
      writeResult("PID", String(status.pid), outputMode);
      writeResult("Uptime", `${Math.round(status.uptimeMs / 1000)}s`, outputMode);
      writeResult("Socket", status.socketPath, outputMode);
      writeResult("Sessions", String(status.sessions.length), outputMode);
      if (status.currentSessionId) {
        writeResult("Current", status.currentSessionId, outputMode);
      }
      if (status.protocols) {
        writeResult("Protocols", status.protocols.join(", "), outputMode);
      }
      if (status.droppedEvents !== undefined) {
        writeResult("Dropped events", String(status.droppedEvents), outputMode);
      }
      const pollErrors = status.pollErrors ?? {};
      const failing = Object.entries(pollErrors).filter(([, count]) => count > 0);
      if (failing.length > 0) {
        writeResult(
          "Poll errors",
          failing.map(([id, count]) => `${id}: ${count}`).join(", "),
          outputMode,
        );
      }
      const lastErrors = status.lastPollErrors ?? {};
      const lastMessages = Object.entries(lastErrors);
      if (lastMessages.length > 0) {
        writeResult(
          "Poll failures",
          lastMessages.map(([id, message]) => `${id}: ${message}`).join("; "),
          outputMode,
        );
      }
      const capsEntries = Object.entries(status.sessionCapabilities ?? {});
      if (capsEntries.length > 0) {
        writeTable(
          ["Session", "Output", "Launch", "HitCount", "Events"],
          capsEntries.map(([id, caps]) => [
            id,
            caps.output ? "Yes" : "No",
            caps.launch ? "Yes" : "No",
            caps.hitCount ? "Yes" : "No",
            caps.eventMode,
          ]),
          outputMode,
        );
      }
    } catch (err) {
      if (err instanceof DaemonError && err.code === "unauthorized") {
        writeError(
          `Daemon authentication failed at ${socketPath}. Stop the old daemon and start it again.`,
          outputMode,
        );
      } else {
        writeMessage("Daemon not running. Start it with: dap daemon start", outputMode);
      }
    }
  });

daemonCmd
  .command("stop")
  .description("Stop the debug daemon and all its sessions")
  .option("--socket <path>", "Daemon socket path")
  .option("--project <name>", "Use a project-scoped daemon socket")
  .action(async (options: { socket?: string; project?: string }) => {
    const socketPath = resolveDaemonSocket(options);
    try {
      const client = await DaemonClient.connect(socketPath, 2000);
      await client.shutdown();
      await waitForFileRemoval(resolveTokenPath(socketPath));
      writeSuccess("Daemon stopped", outputMode);
    } catch (err) {
      if (err instanceof DaemonError && err.code === "unauthorized") {
        writeError(
          `Daemon authentication failed at ${socketPath}. Stop the old daemon and start it again.`,
          outputMode,
        );
      } else {
        writeMessage("Daemon not running", outputMode);
      }
    }
  });

// ─── await - Wait for the next stop event ────────────────────────────────────

program
  .command("await")
  .description("Wait for the next stop event (breakpoint hit, pause, exception)")
  .option("-t, --timeout <ms>", "Maximum time to wait in milliseconds", "30000")
  .option("--all", "Consume historical stop events instead of waiting for new ones")
  .action(async (options: { timeout?: string; all?: boolean }) => {
    try {
      const timeoutMs = parseInt(options?.timeout ?? "30000", 10) || 30000;

      // Daemon mode: server-side await with sequence watermark
      if (daemonMode && daemonClient) {
        const hit = (await daemonClient.awaitStop(
          timeoutMs,
          sessionManager.getCurrentSessionId(),
          undefined,
          options?.all ? "all" : "new",
        )) as {
          seq: number;
          event: { type: string; threadId: string; location: string };
        } | null;
        if (!hit) {
          process.exitCode = 3;
          writeMessage("Timed out waiting for a stop event", outputMode);
          return;
        }
        writeResult("Stop event", hit.event.type, outputMode);
        if (hit.event.type === "terminated" || hit.event.type === "vm_death") {
          return;
        }
        await emitAutoContext(hit.event.threadId);
        return;
      }

      // Local mode: poll waitForEvent for a stop-type event
      const client = requireClient();
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const remaining = Math.max(deadline - Date.now(), 50);
        const event = await client.waitForEvent(remaining);
        if (event && STOP_EVENT_TYPES.includes(event.type)) {
          writeResult("Stop event", event.type, outputMode);
          if (event.type === "terminated" || event.type === "vm_death") {
            return;
          }
          await emitAutoContext(event.threadId);
          return;
        }
      }
      process.exitCode = 3;
      writeMessage("Timed out waiting for a stop event", outputMode);
    } catch (err) {
      writeError(`Await failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── output - Flush buffered output ─────────────────────────────────────────

program
  .command("output")
  .alias("out")
  .description("Flush and show buffered program output")
  .option("-t, --timeout <ms>", "Wait timeout in milliseconds", "500")
  .option("-f, --follow", "Continuously follow output (Ctrl+C to stop)")
  .action(async (options: { timeout?: string; follow?: boolean }) => {
    try {
      const client = requireClient();
      const timeoutMs = parseInt(options?.timeout ?? "500", 10) || 500;
      const followIntervalMs = Math.max(200, Math.min(timeoutMs, 2000));

      // Daemon mode: drain output with server-side cursor semantics
      if (daemonMode && daemonClient) {
        const sessionId = sessionManager.getCurrentSessionId();
        const output = await daemonClient.output(sessionId);
        if (!output.supported) {
          writeMessage(
            `Program output is not available for ${output.protocol} sessions in daemon mode.`,
            outputMode,
          );
          return;
        }
        let dropped = output.dropped;
        if (output.lines.length > 0) {
          writeResult("Output", `${output.lines.length} line(s)`, outputMode);
          for (const line of output.lines) {
            writeMessage(`  ${line}`, outputMode);
          }
        } else {
          writeMessage("No buffered output", outputMode);
        }
        if (dropped > 0) {
          writeMessage(
            `Warning: ${dropped} buffered event(s) were dropped because the daemon buffer is full.`,
            outputMode,
          );
        }

        if (options?.follow) {
          writeMessage("Following output... (Ctrl+C to stop)", outputMode);
          let stopped = false;
          const onSigint = (): void => {
            stopped = true;
          };
          process.once("SIGINT", onSigint);
          try {
            while (!stopped) {
              await new Promise((r) => setTimeout(r, followIntervalMs));
              const next = await daemonClient.output(sessionId);
              for (const line of next.lines) {
                writeMessage(`  ${line}`, outputMode);
              }
              if (next.dropped > dropped) {
                writeMessage(
                  `Warning: ${next.dropped - dropped} buffered event(s) were dropped.`,
                  outputMode,
                );
                dropped = next.dropped;
              }
            }
          } finally {
            process.removeListener("SIGINT", onSigint);
          }
        }
        return;
      }

      // Local mode: drain buffered output events
      const events: string[] = [];
      const MAX_DRAIN = 20;

      for (let i = 0; i < MAX_DRAIN; i++) {
        try {
          const event = await client.waitForEvent(timeoutMs);
          if (event && event.type === "output" && event.data != null) {
            for (const line of formatOutputData(event.data)) {
              events.push(line);
            }
          } else if (!event) {
            break; // Timeout or no more events
          }
        } catch {
          break; // Timeout or no more events
        }
      }

      if (events.length > 0) {
        writeResult("Output", `${events.length} line(s)`, outputMode);
        for (const line of events) {
          writeMessage(`  ${line}`, outputMode);
        }
      } else {
        writeMessage("No buffered output", outputMode);
      }

      if (options?.follow) {
        writeMessage("Following output... (Ctrl+C to stop)", outputMode);
        let stopped = false;
        const onSigint = (): void => {
          stopped = true;
        };
        process.once("SIGINT", onSigint);
        try {
          while (!stopped) {
            const ev = await client.waitForEvent(followIntervalMs);
            if (ev && ev.type === "output" && ev.data != null) {
              for (const line of formatOutputData(ev.data)) {
                writeMessage(`  ${line}`, outputMode);
              }
            }
          }
        } finally {
          process.removeListener("SIGINT", onSigint);
        }
      }
    } catch (err) {
      writeError(`Output flush failed: ${err instanceof Error ? err.message : String(err)}`, outputMode);
    }
  });

// ─── perf - Performance analysis ────────────────────────────────────────────

registerPerfCommands(program, {
  sessionManager,
  getOutputMode: () => outputMode,
  isDaemonMode: () => daemonMode,
  getDaemonClient: () => daemonClient,
});

// ─── Parse ──────────────────────────────────────────────────────────────────

/**
 * Run the CLI with the given arguments
 * @param argv - Command-line arguments (defaults to process.argv)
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
    if (daemonClient) {
      daemonClient.close();
    } else {
      await sessionManager.closeAllSessions();
    }
  }
}

// Allow direct execution (shebang)
const isDirectRun = process.argv[1]?.endsWith("cli/index.ts") ||
  process.argv[1]?.endsWith("cli/index.js") ||
  process.argv[1]?.endsWith("dap");
if (isDirectRun) {
  runCli();
}