import process from "node:process";
import type { Command } from "commander";
import { DaemonClient, DaemonError, STOP_EVENT_TYPES, spawnDaemon } from "../../daemon/index.js";
import { resolveTokenPath } from "../../ipc/index.js";
import { context, formatOutputData, waitForFileRemoval } from "../context.js";
import { markDeprecatedAlias, setDaemonBehavior } from "../command-meta.js";
import { writeError, writeMessage, writeResult, writeSuccess, writeTable, writeCliError } from "../formatter.js";

export function registerDaemonCommands(program: Command): void {
  const daemonCmd = program.command("daemon").description("Manage the persistent debug daemon");

  registerDaemonStart(daemonCmd);
  registerDaemonStatus(daemonCmd);
  registerDaemonStop(daemonCmd);

  // `daemon await` is the canonical location; keep the former top-level alias.
  registerAwaitCommand(daemonCmd, false);
  registerAwaitCommand(program, true);

  registerOutputCommand(program);

  // Daemon management commands must never try to connect to the daemon.
  setDaemonBehavior(daemonCmd, { exempt: true });
  for (const sub of daemonCmd.commands) {
    if (sub.name() !== "await") {
      setDaemonBehavior(sub, { exempt: true });
    }
  }
}

function registerDaemonStart(daemonCmd: Command): void {
  daemonCmd
    .command("start")
    .description("Start the debug daemon (persists sessions across commands)")
    .option("--idle-timeout <ms>", "Stop the daemon after this many idle milliseconds")
    .option("--no-auth", "Disable token authentication (testing only)")
    .action(async (options: { socket?: string; project?: string; idleTimeout?: string; auth?: boolean }) => {
      const noAuth = options.auth === false;
      try {
        const socketPath = context.resolveDaemonSocket(options);

        try {
          const probe = await DaemonClient.connect(socketPath, 2000);
          const pong = await probe.ping();
          probe.close();
          writeMessage(
            `Daemon already running (pid ${pong.pid}) on ${socketPath}`,
            context.outputMode,
          );
          return;
        } catch (err) {
          if (err instanceof DaemonError && err.code === "protocol_mismatch") {
            writeError(
              `${err.message} Run 'dap daemon stop --socket ${socketPath}' and start it again.`,
              context.outputMode,
            );
            return;
          }
          if (err instanceof DaemonError && err.code === "timeout") {
            writeError(
              `Daemon at ${socketPath} exists but is not responding. Stop it manually before starting a new one.`,
              context.outputMode,
            );
            return;
          }
          if (err instanceof DaemonError && err.code === "unauthorized") {
            writeError(
              `Daemon at ${socketPath} rejected authentication (token mismatch). Stop it and start again.`,
              context.outputMode,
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
          context.outputMode,
        );
        writeMessage(`Daemon log: ${result.logPath}`, context.outputMode);
        if (noAuth) {
          writeMessage(
            "Warning: token authentication is disabled (--no-auth). Any local process can talk to this daemon.",
            context.outputMode,
          );
        }
      } catch (err) {
        writeCliError(err, context.outputMode, "Daemon start failed");
      }
    });
}

function registerDaemonStatus(daemonCmd: Command): void {
  daemonCmd
    .command("status")
    .description("Show daemon status (sessions, uptime, socket path)")
    .action(async (options: { socket?: string; project?: string }) => {
      const socketPath = context.resolveDaemonSocket(options);
      try {
        const client = await DaemonClient.connect(socketPath, 2000);
        const status = (await client.status()) as {
          pid: number;
          uptimeMs: number;
          socketPath: string;
          sessions: Array<{ id: string; protocol: string; target: string }>;
          protocols?: string[];
          packageVersion?: string;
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

        writeResult("Status", "running", context.outputMode);
        writeResult("PID", String(status.pid), context.outputMode);
        if (status.packageVersion) {
          writeResult("Version", status.packageVersion, context.outputMode);
        }
        writeResult("Uptime", `${Math.round(status.uptimeMs / 1000)}s`, context.outputMode);
        writeResult("Socket", status.socketPath, context.outputMode);
        writeResult("Sessions", String(status.sessions.length), context.outputMode);
        if (status.currentSessionId) {
          writeResult("Current", status.currentSessionId, context.outputMode);
        }
        if (status.protocols) {
          writeResult("Protocols", status.protocols.join(", "), context.outputMode);
        }
        if (status.droppedEvents !== undefined) {
          writeResult("Dropped events", String(status.droppedEvents), context.outputMode);
        }
        const pollErrors = status.pollErrors ?? {};
        const failing = Object.entries(pollErrors).filter(([, count]) => count > 0);
        if (failing.length > 0) {
          writeResult(
            "Poll errors",
            failing.map(([id, count]) => `${id}: ${count}`).join(", "),
            context.outputMode,
          );
        }
        const lastErrors = status.lastPollErrors ?? {};
        const lastMessages = Object.entries(lastErrors);
        if (lastMessages.length > 0) {
          writeResult(
            "Poll failures",
            lastMessages.map(([id, message]) => `${id}: ${message}`).join("; "),
            context.outputMode,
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
            context.outputMode,
          );
        }
      } catch (err) {
        if (err instanceof DaemonError && err.code === "unauthorized") {
          writeError(
            `Daemon authentication failed at ${socketPath}. Stop the old daemon and start it again.`,
            context.outputMode,
          );
        } else {
          writeMessage("Daemon not running. Start it with: dap daemon start", context.outputMode);
        }
      }
    });
}

function registerDaemonStop(daemonCmd: Command): void {
  daemonCmd
    .command("stop")
    .description("Stop the debug daemon and all its sessions")
    .action(async (options: { socket?: string; project?: string }) => {
      const socketPath = context.resolveDaemonSocket(options);
      try {
        const client = await DaemonClient.connect(socketPath, 2000);
        await client.shutdown();
        await waitForFileRemoval(resolveTokenPath(socketPath));
        writeSuccess("Daemon stopped", context.outputMode);
      } catch (err) {
        if (err instanceof DaemonError && err.code === "unauthorized") {
          writeError(
            `Daemon authentication failed at ${socketPath}. Stop the old daemon and start it again.`,
            context.outputMode,
          );
        } else {
          writeMessage("Daemon not running", context.outputMode);
        }
      }
    });
}

function registerAwaitCommand(parent: Command, asAlias: boolean): void {
  const cmd = parent
    .command("await")
    .description("Wait for the next stop event (breakpoint hit, pause, exception)")
    .option("-t, --timeout <ms>", "Maximum time to wait in milliseconds (timeout exits 124)", "30000")
    .option("--all", "Consume historical stop events instead of waiting for new ones")
    .action(async (options: { timeout?: string; all?: boolean }) => {
      try {
        const timeoutMs = Number.parseInt(options?.timeout ?? "30000", 10);
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
          writeError("--timeout must be a positive integer", context.outputMode);
          return;
        }

        // Daemon mode: server-side await with sequence watermark
        if (context.daemonMode && context.daemonClient) {
          const hit = (await context.daemonClient.awaitStop(
            timeoutMs,
            context.sessionManager.getCurrentSessionId(),
            undefined,
            options?.all ? "all" : "new",
          )) as {
            seq: number;
            event: { type: string; threadId: string; location: string };
          } | null;
          if (!hit) {
            process.exitCode = 124;
            writeMessage("Timed out waiting for a stop event", context.outputMode);
            return;
          }
          writeResult("Stop event", hit.event.type, context.outputMode);
          if (hit.event.type === "terminated" || hit.event.type === "vm_death") {
            return;
          }
          await context.emitAutoContext(hit.event.threadId);
          return;
        }

        // Local mode: poll waitForEvent for a stop-type event
        const client = context.requireClient();
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const remaining = Math.max(deadline - Date.now(), 50);
          const event = await client.waitForEvent(remaining);
          if (event && STOP_EVENT_TYPES.includes(event.type)) {
            writeResult("Stop event", event.type, context.outputMode);
            if (event.type === "terminated" || event.type === "vm_death") {
              return;
            }
            await context.emitAutoContext(event.threadId);
            return;
          }
        }
        process.exitCode = 124;
        writeMessage("Timed out waiting for a stop event", context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Await failed");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, "daemon");
}

function registerOutputCommand(program: Command): void {
  program
    .command("output")
    .alias("out")
    .description("Flush and show buffered program output")
    .option("-t, --timeout <ms>", "Wait timeout in milliseconds", "500")
    .option("-f, --follow", "Continuously follow output (Ctrl+C to stop)")
    .action(async (options: { timeout?: string; follow?: boolean }) => {
      try {
        const client = context.requireClient();
        const timeoutMs = parseInt(options?.timeout ?? "500", 10) || 500;
        const followIntervalMs = Math.max(200, Math.min(timeoutMs, 2000));

        // Daemon mode: drain output with server-side cursor semantics
        if (context.daemonMode && context.daemonClient) {
          const sessionId = context.sessionManager.getCurrentSessionId();
          const output = await context.daemonClient.output(sessionId);
          if (!output.supported) {
            writeMessage(
              `Program output is not available for ${output.protocol} sessions in daemon mode.`,
              context.outputMode,
            );
            return;
          }
          let dropped = output.dropped;
          if (output.lines.length > 0) {
            writeResult("Output", `${output.lines.length} line(s)`, context.outputMode);
            for (const line of output.lines) {
              writeMessage(`  ${line}`, context.outputMode);
            }
          } else {
            writeMessage("No buffered output", context.outputMode);
          }
          if (dropped > 0) {
            writeMessage(
              `Warning: ${dropped} buffered event(s) were dropped because the daemon buffer is full.`,
              context.outputMode,
            );
          }

          if (options?.follow) {
            writeMessage("Following output... (Ctrl+C to stop)", context.outputMode);
            let stopped = false;
            const onSigint = (): void => {
              stopped = true;
            };
            process.once("SIGINT", onSigint);
            try {
              while (!stopped) {
                await new Promise((r) => setTimeout(r, followIntervalMs));
                const next = await context.daemonClient.output(sessionId);
                for (const line of next.lines) {
                  writeMessage(`  ${line}`, context.outputMode);
                }
                if (next.dropped > dropped) {
                  writeMessage(
                    `Warning: ${next.dropped - dropped} buffered event(s) were dropped.`,
                    context.outputMode,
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
          writeResult("Output", `${events.length} line(s)`, context.outputMode);
          for (const line of events) {
            writeMessage(`  ${line}`, context.outputMode);
          }
        } else {
          writeMessage("No buffered output", context.outputMode);
        }

        if (options?.follow) {
          writeMessage("Following output... (Ctrl+C to stop)", context.outputMode);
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
                  writeMessage(`  ${line}`, context.outputMode);
                }
              }
            }
          } finally {
            process.removeListener("SIGINT", onSigint);
          }
        }
      } catch (err) {
        writeCliError(err, context.outputMode, "Output flush failed");
      }
    });
}
