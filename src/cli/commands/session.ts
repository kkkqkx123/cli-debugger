import process from "node:process";
import type { Command } from "commander";
import { DaemonCommands } from "../../daemon/index.js";
import { getRegisteredProtocols, hasProtocol, isExperimentalProtocol } from "../../protocol/client.js";
import { detectProtocol } from "../../sdk/config/index.js";
import type { DebugConfig } from "../../types/config.js";
import {
  isLoopbackHost,
  normalizeSourceMap,
  parseAttachEndpoint,
  resolveProtocolDefaultPort,
} from "../../types/config.js";
import { suggestLaunchCommand } from "../../daemon/launch.js";
import type { BreakpointInfo } from "../../types/debug.js";
import type { SessionInfo } from "../../session/manager.js";
import { context } from "../context.js";
import { markDeprecatedAlias, setDaemonBehavior } from "../command-meta.js";
import { writeError, writeMessage, writeResult, writeSuccess, writeTable, writeCliError } from "../formatter.js";

/** Protocol default ports shown in the debug help text (kept in sync with PROTOCOL_DEFAULT_PORTS) */
const PORT_HELP =
  "Debug adapter port (default: protocol-specific; jdwp 5005, dlv 2345, py-debug 5678, js-debug 9229, lldb 12345, dotnet 4711, ruby 1234, php 9003)";

export function registerSessionCommands(program: Command): void {
  const group = program.command("session").description("Session lifecycle (debug, stop, restart, sessions)");
  registerSessionGroup(group, "session", false);
  // Preserve the former top-level commands as hidden compatibility aliases.
  registerSessionGroup(program, "session", true);
}

function registerSessionGroup(parent: Command, groupName: string, asAlias: boolean): void {
  registerDebug(parent, groupName, asAlias);
  registerStop(parent, groupName, asAlias);
  registerRestart(parent, groupName, asAlias);
  registerSessions(parent, groupName, asAlias);
}

function registerDebug(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("debug")
    .description("Start a new debug session")
    .argument("[protocol]", "Debug protocol (dlv, jdwp, lldb, py-debug, js-debug, dotnet, ruby, php) - auto-detected if not specified based on program extension")
    .option("-H, --host <host>", "Debug adapter host", "127.0.0.1")
    .option("-p, --port <port>", PORT_HELP)
    .option("-t, --timeout <ms>", "Connection timeout", "30000")
    .option("-e, --break-on-exception", "Set breakpoint on exception")
    .option("--program <path>", "Program/binary path to debug (launched by the daemon)")
    .option("--launch-command <cmd>", "Custom target/adapter launch command")
    .option("--launch-config <json>", "Adapter launch configuration as JSON object")
    .option("--no-launch", "Attach without launching a target")
    .option("--attach <host:port>", "Remote attach to existing debug adapter")
    .option("--pid <pid>", "Attach to running process by PID (requires lldb; the tracer must be an ancestor of the target or hold CAP_SYS_PTRACE, see kernel.yama.ptrace_scope)")
    .argument("[args...]", "Program arguments (passed after --)")
    .action(async (
      protocol: string | undefined,
      args: string[],
      options: {
        host: string;
        port?: string;
        timeout: string;
        breakOnException?: boolean;
        program?: string;
        launchCommand?: string;
        launchConfig?: string;
        launch?: boolean;
        attach?: string;
        pid?: string;
      },
      command: Command,
    ) => {
      try {
        const programArgs = args ?? [];

        let resolvedProtocol = protocol;
        if (!resolvedProtocol && options.program) {
          resolvedProtocol = detectProtocol(options.program);
          writeMessage(`Auto-detected protocol: ${resolvedProtocol}`, context.outputMode);
        }
        if (!resolvedProtocol) {
          writeError("Protocol is required. Specify it or use --program for auto-detection.", context.outputMode);
          process.exit(1);
        }
        if (!hasProtocol(resolvedProtocol)) {
          const looksLikePath = resolvedProtocol.includes("/") || resolvedProtocol.includes("\\");
          writeError(
            looksLikePath
              ? `Unknown protocol '${resolvedProtocol}'. It looks like a program path; use --program <path> to auto-detect the protocol.`
              : `Unknown protocol '${resolvedProtocol}'. Use --program <path> for auto-detection or one of: ${getRegisteredProtocols().join(", ")}.`,
            context.outputMode,
          );
          process.exit(1);
        }
        if (typeof resolvedProtocol === "string" && isExperimentalProtocol(resolvedProtocol)) {
          writeMessage(
            `Note: protocol '${resolvedProtocol}' is experimental; behavior may change without a major release.`,
            context.outputMode,
          );
        }

        if (options.attach && options.pid) {
          writeError("--pid cannot be combined with --attach; use one attach mode.", context.outputMode);
          process.exit(1);
        }

        if (options.attach) {
          try {
            const parsed = parseAttachEndpoint(options.attach);
            options.host = parsed.host;
            options.port = String(parsed.port);
            writeMessage(`Remote attach mode: connecting to ${options.attach}`, context.outputMode);
          } catch (err) {
            writeError(err instanceof Error ? err.message : String(err), context.outputMode);
            process.exit(1);
          }
        }

        const protocolDefaultPort = resolveProtocolDefaultPort(resolvedProtocol);
        const portSource = command.getOptionValueSource("port");
        let resolvedPort = protocolDefaultPort;
        if (options.attach) {
          resolvedPort = Number.parseInt(options.port ?? "", 10) || protocolDefaultPort;
        } else if (portSource === "cli") {
          const explicitPort = Number.parseInt(options.port ?? "", 10);
          if (!Number.isInteger(explicitPort) || explicitPort <= 0 || explicitPort > 65535) {
            writeError("Invalid --port value. Use an integer between 1 and 65535.", context.outputMode);
            process.exit(1);
          }
          resolvedPort = explicitPort;
        }

        const config: Record<string, unknown> = {
          protocol: resolvedProtocol,
          host: options.host,
          port: resolvedPort,
          timeout: parseInt(options.timeout, 10) || 30000,
        };
        const cliSourceMap = normalizeSourceMap(context.sourceMaps);
        if (cliSourceMap) {
          config["sourceMap"] = cliSourceMap;
        }
        if (!isLoopbackHost(String(config["host"] ?? ""))) {
          writeMessage("Remote target uses a plaintext connection. Use only on trusted networks or via port forwarding.", context.outputMode);
        }

        if (options.pid) {
          const pid = parseInt(options.pid, 10);
          if (isNaN(pid) || pid <= 0) {
            writeError("Invalid PID value", context.outputMode);
            process.exit(1);
          }
          if (resolvedProtocol !== "lldb") {
            writeError(`PID attach is only supported by lldb; for '${resolvedProtocol}' start the debugger manually and connect via host/port`, context.outputMode);
            process.exit(1);
          }
          if (!options.program) {
            writeError("LLDB PID attach requires --program <target> as the executable path", context.outputMode);
            process.exit(1);
          }
          config["attachPid"] = pid;
          config["target"] = options.program;
          writeMessage(`Attach to PID mode: ${pid}`, context.outputMode);
        }

        if (resolvedProtocol === "lldb" && options.program && !options.pid) {
          config["target"] = options.program;
        }

        if (options.program) config["program"] = options.program;
        if (programArgs.length > 0) config["launchArgs"] = programArgs;
        if (options.launchCommand) config["launchCommand"] = options.launchCommand;
        if (options.launchConfig !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(options.launchConfig);
          } catch {
            writeError("Invalid --launch-config JSON", context.outputMode);
            process.exit(1);
          }
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            writeError("Invalid --launch-config JSON: expected an object", context.outputMode);
            process.exit(1);
          }
          config["launchConfig"] = parsed;
        }
        config["launch"] = options.launch !== false && !options.attach && !options.pid;

        if (config["launch"] && options.program && !isLoopbackHost(String(config["host"] ?? "")) && !options.launchCommand) {
          writeError(`Launch with a remote host '${config["host"]}' is not supported; start the target on the remote host and use --no-launch --attach host:port, or connect via port forwarding to a loopback address`, context.outputMode);
          process.exit(1);
        }

        if ((resolvedProtocol === "dotnet" || resolvedProtocol === "ruby" || resolvedProtocol === "php") && config["launch"] && !options.launchCommand) {
          writeError(`Protocol '${resolvedProtocol}' does not manage local launch; start the adapter manually and connect with --no-launch --attach host:port, or provide --launch-command (example: ${suggestLaunchCommand(resolvedProtocol)})`, context.outputMode);
          process.exit(1);
        }

        const sessionId = await context.sessionManager.createSession(config as DebugConfig);
        const targetInfo = options.program ?? `${config["host"]}:${config["port"]}`;
        writeSuccess(`Debug session started: ${sessionId} (${resolvedProtocol}://${targetInfo})`, context.outputMode);

        if (programArgs.length > 0) {
          writeResult("Program Args", programArgs.join(" "), context.outputMode);
        }

        const client = context.sessionManager.getCurrentClient();
        if (client) {
          try {
            const ver = await client.version();
            writeResult("Protocol Version", ver.protocolVersion, context.outputMode);
            writeResult("Runtime", `${ver.runtimeName} ${ver.runtimeVersion}`, context.outputMode);
          } catch {
            // Version info is optional
          }

          if (options.breakOnException) {
            try {
              const bpId = await client.setBreakpoint("exception", undefined, "exception");
              writeSuccess(`Exception breakpoint set (${bpId})`, context.outputMode);
            } catch {
              writeMessage("Exception breakpoints not supported by this protocol", context.outputMode);
            }
          }
        }

        await context.emitAutoContext();
      } catch (err) {
        writeCliError(err, context.outputMode, "Failed to start debug session");
        process.exit(1);
      }
    });
  // `debug` creates a session itself; never auto-attach to an existing one.
  setDaemonBehavior(cmd, { skipAttach: true });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}

function registerStop(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("stop")
    .description("Stop the current debug session")
    .argument("[session-id]", "Session ID to stop (defaults to current; prefers global --session)")
    .action(async (sessionId: string | undefined, command: Command) => {
      try {
        const globalSession = (command.optsWithGlobals() as { session?: string }).session;
        if (globalSession !== undefined && sessionId !== undefined && globalSession !== sessionId) {
          writeError(
            `Conflicting session ids: positional '${sessionId}' and --session '${globalSession}'. Specify only one.`,
            context.outputMode,
          );
          return;
        }
        const sid = globalSession ?? sessionId ?? context.sessionManager.getCurrentSessionId();
        if (!sid) {
          writeError("No active session to stop", context.outputMode);
          return;
        }
        if (context.daemonMode && context.daemonClient) {
          await context.daemonClient.request(DaemonCommands.stop, {}, sid);
          writeSuccess(`Session ${sid} stopped`, context.outputMode);
          return;
        }
        await context.sessionManager.closeSession(sid);
        writeSuccess(`Session ${sid} stopped`, context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Failed to stop session");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}

function registerRestart(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("restart")
    .description("Restart the current debug session (preserves breakpoints)")
    .argument("[session-id]", "Session ID to restart (defaults to current)")
    .action(async (sessionId?: string) => {
      try {
        const session = context.sessionManager.getSession(sessionId);
        if (!session) {
          writeError("No active session to restart", context.outputMode);
          return;
        }

        const sid = sessionId ?? context.sessionManager.getCurrentSessionId() ?? "";
        const client = session.client;

        let savedBreakpoints: BreakpointInfo[] = [];
        try {
          savedBreakpoints = await client.breakpoints();
        } catch {
          // Ignore
        }

        await context.sessionManager.closeSession(sid);
        const newSessionId = await context.sessionManager.createSession(session.config);
        const newClient = context.sessionManager.getCurrentClient();

        if (newClient && savedBreakpoints.length > 0) {
          for (const bp of savedBreakpoints) {
            try {
              await newClient.setBreakpoint(bp.location, bp.condition);
            } catch {
              // Ignore individual breakpoint restore failures
            }
          }
          writeMessage(`Restored ${savedBreakpoints.length} breakpoints`, context.outputMode);
        }

        writeSuccess(`Session restarted: ${sid} -> ${newSessionId}`, context.outputMode);
        await context.emitAutoContext();
      } catch (err) {
        writeCliError(err, context.outputMode, "Failed to restart session");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}

function registerSessions(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("sessions")
    .description("List all active debug sessions")
    .action(async () => {
      try {
        if (context.daemonMode && context.daemonClient) {
          const status = (await context.daemonClient.status()) as {
            sessions?: SessionInfo[];
            currentSessionId?: string;
          };
          const sessions = status.sessions ?? [];
          if (sessions.length === 0) {
            writeMessage("No active sessions", context.outputMode);
            return;
          }
          const currentId = status.currentSessionId;
          writeTable(
            ["ID", "Protocol", "Target", "Status", "Thread"],
            sessions.map((s) => [
              s.id === currentId ? `${s.id} *` : s.id,
              s.protocol,
              s.remote ? `${s.target} (remote)` : s.target,
              s.status,
              s.activeThreadId ?? "-",
            ]),
            context.outputMode,
          );
          return;
        }

        const sessions = context.sessionManager.listSessions();
        if (sessions.length === 0) {
          writeMessage("No active sessions", context.outputMode);
          return;
        }

        const currentId = context.sessionManager.getCurrentSessionId();
        writeTable(
          ["ID", "Protocol", "Target", "Status", "Thread"],
          sessions.map((s) => [
            s.id === currentId ? `${s.id} *` : s.id,
            s.protocol,
            s.remote ? `${s.target} (remote)` : s.target,
            s.status,
            s.activeThreadId ?? "-",
          ]),
          context.outputMode,
        );
      } catch (err) {
        writeCliError(err, context.outputMode, "List sessions failed");
      }
    });
  // `sessions` only lists; it does not attach to a session.
  setDaemonBehavior(cmd, { skipAttach: true });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}
