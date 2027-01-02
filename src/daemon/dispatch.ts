import process from "node:process";
import { PACKAGE_VERSION } from "../version.js";
import { getRegisteredProtocols } from "../protocol/client.js";
import type { DebugConfig, DebugEvent } from "../types/index.js";
import type { ExtendedDebugProtocol } from "../protocol/extended.js";
import { hasFeature } from "../protocol/extended.js";
import { EventBuffer, STOP_EVENT_TYPES } from "./eventBuffer.js";
import { createSessionBackend, OUTPUT_PROTOCOLS } from "./backend.js";
import type { TargetController } from "./backend.js";
import { mapBreakpointLocationToRemote, sourceMapFromConfig } from "../types/config.js";
import { LaunchError, launchTarget } from "./launch.js";
import { DaemonCommands, INVOKE_METHODS, PROTOCOL_VERSION, serializeValue } from "./protocol.js";
import { IpcCommandError as CommandError, collectIpcStatus, resolveIpcCommand } from "../ipc/commands.js";
import type { AwaitMode, IpcRequest } from "./protocol.js";
import type { IpcConnection } from "../ipc/index.js";
import type { DaemonServer } from "./server.js";

function extractOutputLines(data: unknown): string[] {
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
 * Daemon IPC command dispatch
 *
 * Extracted from DaemonServer so the large command switch lives apart from
 * the server lifecycle. The server passes itself in; handlers reach session
 * state and helpers through the (now public) members it exposes.
 */
export async function dispatchCommand(
  server: DaemonServer,
  req: IpcRequest,
  conn?: IpcConnection,
): Promise<unknown> {
    const params = req.params ?? {};

    switch (req.command) {
      case DaemonCommands.hello: {
        const version = Number(params["protocolVersion"]);
        if (version !== PROTOCOL_VERSION) {
          throw new CommandError(
            "protocol_mismatch",
            `Daemon protocol version ${PROTOCOL_VERSION} does not match client version ${version || "unknown"}. Restart the daemon.`,
          );
        }
        if (server.token) {
          const provided = typeof params["token"] === "string" ? params["token"] : "";
          if (!server.tokensMatch(server.token, provided)) {
            throw new CommandError(
              "unauthorized",
              "Daemon authentication required. Start the daemon again or check the token file.",
            );
          }
        }
        return {
          protocolVersion: PROTOCOL_VERSION,
          packageVersion: PACKAGE_VERSION,
          protocols: getRegisteredProtocols(),
        };
      }

      case DaemonCommands.ping:
        return {
          pong: true,
          pid: process.pid,
          uptimeMs: Date.now() - server.startedAt,
          socketPath: server.socketPath,
        };

      case DaemonCommands.status:
        return {
          socketPath: server.socketPath,
          pid: process.pid,
          uptimeMs: Date.now() - server.startedAt,
          protocolVersion: PROTOCOL_VERSION,
          packageVersion: PACKAGE_VERSION,
          protocols: getRegisteredProtocols(),
          currentSessionId: server.manager.getCurrentSessionId(),
          idleTimeoutMs: server.idleTimeoutMs,
          sessions: serializeValue(server.manager.listSessions()),
          bufferedEvents: Object.fromEntries(
            Array.from(server.buffers.entries()).map(([id, b]) => [id, b.size()]),
          ),
          droppedEvents: Array.from(server.buffers.values()).reduce(
            (sum, b) => sum + b.dropped,
            0,
          ),
          pollErrors: Object.fromEntries(server.pollErrors),
          lastPollErrors: Object.fromEntries(server.lastPollErrors),
          sessionCapabilities: Object.fromEntries(
            Array.from(server.backends.entries()).map(([id, backend]) => [
              id,
              backend.capabilities,
            ]),
          ),
          ...collectIpcStatus(server.domainState),
        };

      case DaemonCommands.sessions:
        return serializeValue(server.manager.listSessions());

      case DaemonCommands.debug: {
        if (server.stopping) {
          throw new CommandError("shutting_down", "Daemon is shutting down; no new sessions");
        }
        const config = params["config"] as DebugConfig | undefined;
        if (!config) {
          throw new CommandError("invalid_params", "debug requires a config parameter");
        }
        let target: TargetController | null;
        try {
          target = await launchTarget(config);
        } catch (err) {
          const code = err instanceof LaunchError ? err.code : "launch_failed";
          throw new CommandError(
            code,
            err instanceof Error ? err.message : String(err),
          );
        }
        let sessionId: string;
        try {
          sessionId = await server.manager.createSession(config);
        } catch (err) {
          await target?.stop();
          throw err;
        }
        const client = server.manager.getClient(sessionId);
        if (!client) {
          await target?.stop();
          throw new CommandError("session_failed", "Failed to create debug session");
        }
        server.backends.set(
          sessionId,
          createSessionBackend(sessionId, config, client, target ?? undefined),
        );
        server.buffers.set(sessionId, new EventBuffer(server.capacity));
        server.outputCursors.set(sessionId, 0);
        server.enableEventPush(sessionId);
        if (conn) server.boundSessions.set(conn, sessionId);
        return {
          sessionId,
          protocol: client.protocolName(),
          languages: client.supportedLanguages(),
          connected: client.isConnected(),
          capabilities: server.backends.get(sessionId)?.capabilities,
        };
      }

      case DaemonCommands.attach: {
        if (server.stopping) {
          throw new CommandError("shutting_down", "Daemon is shutting down; no new sessions");
        }
        const sid = server.resolveSessionId(req, conn);
        if (!sid) {
          throw new CommandError("no_session", "No active session on the daemon");
        }
        const session = server.manager.getSession(sid);
        if (!session) {
          throw new CommandError("session_not_found", `Session '${sid}' not found`);
        }
        server.manager.setCurrentSession(sid);
        if (conn) server.boundSessions.set(conn, sid);
        const client = session.client;
        return {
          sessionId: sid,
          protocol: client.protocolName(),
          languages: client.supportedLanguages(),
          connected: client.isConnected(),
          host: session.config.host,
          port: session.config.port,
          config: session.config,
          activeThreadId: session.activeThreadId,
          activeFrameIndex: session.activeFrameIndex,
          capabilities: server.getCapabilities(sid, client.protocolName()),
        };
      }

      case DaemonCommands.state: {
        const sid = server.resolveSessionId(req, conn);
        const session = server.manager.getSession(sid ?? "");
        if (!session || !sid) {
          throw new CommandError(
            "no_session",
            sid ? `Session '${sid}' not found` : "No active session",
          );
        }
        if (typeof params["activeThreadId"] === "string") {
          session.activeThreadId = params["activeThreadId"];
        }
        if (typeof params["activeFrameIndex"] === "number") {
          session.activeFrameIndex = params["activeFrameIndex"];
        }
        return {
          sessionId: sid,
          activeThreadId: session.activeThreadId,
          activeFrameIndex: session.activeFrameIndex,
        };
      }

      case DaemonCommands.seq: {
        const sid = server.resolveSessionId(req, conn);
        return { sessionId: sid, seq: server.latestSeq(sid) };
      }

      case DaemonCommands.stop: {
        const sid = server.resolveSessionId(req, conn);
        if (!sid) {
          throw new CommandError("no_session", "No active session to stop");
        }
        if (!server.manager.getSession(sid)) {
          throw new CommandError("session_not_found", `Session '${sid}' not found`);
        }
        await server.closeSession(sid);
        if (conn) server.boundSessions.delete(conn);
        return { stopped: sid };
      }

      case DaemonCommands.invoke: {
        const { id: sid, client } = server.requireSession(req, conn);
        const method = params["method"] as string | undefined;
        const args = (params["args"] as unknown[] | undefined) ?? [];
        const spec = method === undefined ? undefined : INVOKE_METHODS.find((m) => m.method === method);
        if (!method || !spec) {
          throw new CommandError("method_not_allowed", `Method '${method ?? ""}' is not allowed for remote invocation`);
        }
        // Declarative capability gate: extended methods are rejected before
        // reaching the protocol client when the session lacks the feature.
        if (
          spec.requiresFeature !== undefined &&
          !hasFeature(client as ExtendedDebugProtocol, spec.requiresFeature)
        ) {
          throw new CommandError("unsupported_operation", `Method '${method}' is not supported by this session`);
        }
        // Overrides first: enable/disable breakpoints go through the
        // daemon-side SessionManager so the simulated fallback
        // (remove+cache / re-set) persists across CLI runs; resume updates
        // the paused-state bookkeeping used by logpoint auto-continue.
        const override = server.invokeOverrides.get(method);
        if (override) {
          return serializeValue(await override(client, sid, args));
        }
        if (method === "setBreakpoint" && args.length > 0 && typeof args[0] === "string") {
          const stored = server.manager.getSession(sid)?.config as Record<string, unknown> | undefined;
          const mapped = mapBreakpointLocationToRemote(args[0], stored ? sourceMapFromConfig(stored) : undefined);
          args[0] = mapped;
        }
        const fn = (client as unknown as Record<string, unknown>)[method];
        if (typeof fn !== "function") {
          throw new CommandError("unsupported_operation", `Method '${method}' is not supported by this session`);
        }
        return serializeValue(await (fn as (...a: unknown[]) => unknown).apply(client, args));
      }

      case DaemonCommands.waitForEvent: {
        const sid = server.requireSession(req, conn).id;
        const timeoutMs = Number(params["timeoutMs"] ?? 0) || 0;
        // Cursor read/fetch/write is atomic per connection so concurrent
        // requests cannot observe the same cursor and duplicate events.
        const fetchEvent = async (): Promise<DebugEvent | null> => {
          const buffer = server.getBuffer(sid);
          const cursor = server.getEventCursor(sid, conn);
          const pending = buffer.since(cursor)[0];
          if (pending) {
            server.setEventCursor(sid, pending.seq, conn);
            return pending.event;
          }
          if (timeoutMs <= 0) return null;
          const buffered = await buffer.waitForAny(timeoutMs);
          if (buffered) {
            server.setEventCursor(sid, buffered.seq, conn);
          }
          return buffered?.event ?? null;
        };
        return serializeValue(conn ? await server.withCursorLock(conn, fetchEvent) : await fetchEvent());
      }

      case DaemonCommands.await: {
        const sid = server.requireSession(req, conn).id;
        const rawTimeout = params["timeoutMs"];
        const parsedTimeout =
          rawTimeout === undefined || rawTimeout === null ? 30000 : Number(rawTimeout);
        const timeoutMs =
          Number.isFinite(parsedTimeout) && parsedTimeout >= 0 ? parsedTimeout : 30000;
        const mode: AwaitMode =
          params["mode"] === "new" || params["mode"] === "all"
            ? params["mode"]
            : "since";
        const hasExplicitSeq =
          params["afterSeq"] !== undefined && params["afterSeq"] !== null;
        const deadline = Date.now() + timeoutMs;
        const buffered = await server.withAwaitLock(sid, async () => {
          const buffer = server.getBuffer(sid);
          let afterSeq: number;
          if (hasExplicitSeq) {
            afterSeq = Number(params["afterSeq"]) || 0;
          } else if (mode === "new") {
            afterSeq = buffer.latest()?.seq ?? 0;
          } else if (mode === "all") {
            // "all" consumes unconsumed stops in order (cursor semantics).
            // When this session has never awaited before, fall back to the
            // most recent buffered stop so a fresh consumer still learns
            // where the target stopped.
            const cursor = server.awaitCursors.get(sid) ?? 0;
            const neverAwaited = !server.awaitCursors.has(sid);
            const unconsumedStop = buffer
              .since(cursor)
              .find((e) => STOP_EVENT_TYPES.includes(e.event.type));
            const lastStop = buffer
              .since(0)
              .filter((e) => STOP_EVENT_TYPES.includes(e.event.type))
              .pop();
            afterSeq =
              unconsumedStop !== undefined
                ? cursor
                : neverAwaited && lastStop !== undefined
                  ? lastStop.seq - 1
                  : cursor;
          } else {
            afterSeq = server.awaitCursors.get(sid) ?? 0;
          }
          const remaining = Math.max(0, deadline - Date.now());
          const controller = new AbortController();
          server.activeAwaits.set(sid, controller);
          try {
            const hit = await buffer.waitForStop(afterSeq, remaining, controller.signal);
            if (hit && !hasExplicitSeq) {
              server.awaitCursors.set(
                sid,
                Math.max(server.awaitCursors.get(sid) ?? 0, hit.seq),
              );
            }
            return hit;
          } finally {
            if (server.activeAwaits.get(sid) === controller) {
              server.activeAwaits.delete(sid);
            }
          }
        });
        return serializeValue(buffered);
      }

      case DaemonCommands.awaitCancel: {
        const sid = server.requireSession(req, conn).id;
        const controller = server.activeAwaits.get(sid);
        if (controller !== undefined) {
          controller.abort();
          return { cancelled: true };
        }
        return { cancelled: false };
      }

      case DaemonCommands.logpointContinue: {
        const sid = server.requireSession(req, conn).id;
        const threadId = typeof params["threadId"] === "string" ? params["threadId"] : undefined;
        const continued = await server.withLogpointLock(sid, async () => {
          // Single source of truth for the target's paused state: only the
          // first consumer after a stop issues the resume, later ones are
          // folded so concurrent logpoint hits cannot double-continue.
          if (server.pausedStates.get(sid) !== true) return false;
          const client = server.manager.getClient(sid);
          if (!client) return false;
          await client.resume(threadId);
          server.pausedStates.set(sid, false);
          return true;
        });
        return { continued };
      }

      case DaemonCommands.events: {
        const sid = server.requireSession(req, conn).id;
        const since = Number(params["since"] ?? 0) || 0;
        return serializeValue(server.getBuffer(sid).since(since));
      }

      case DaemonCommands.output: {
        const { id: sid, client } = server.requireSession(req, conn);
        const protocol = client.protocolName();
        const supported =
          server.backends.get(sid)?.capabilities.output ??
          OUTPUT_PROTOCOLS.has(protocol);
        const drain = async (): Promise<{ lines: string[]; dropped: number }> => {
          const buffer = server.getBuffer(sid);
          const cursor = server.outputCursors.get(sid) ?? 0;
          const lines: string[] = [];
          let newCursor = cursor;
          for (const buffered of buffer.since(cursor)) {
            if (buffered.event.type === "output" && buffered.event.data != null) {
              for (const line of extractOutputLines(buffered.event.data)) {
                lines.push(line);
              }
            }
            newCursor = Math.max(newCursor, buffered.seq);
          }
          server.outputCursors.set(sid, newCursor);
          return { lines, dropped: buffer.dropped };
        };
        const drained = conn ? await server.withCursorLock(conn, drain) : await drain();
        return { lines: drained.lines, supported, protocol, dropped: drained.dropped };
      }

      case DaemonCommands.shutdown: {
        setTimeout(() => {
          void server.stop();
        }, 10);
        return { shuttingDown: true };
      }

      default: {
        const handler = resolveIpcCommand(req.command);
        if (handler !== undefined) {
          const context = {
            ...(req.sessionId === undefined ? {} : { sessionId: req.sessionId }),
            state: server.domainState,
            requireSession: () => server.requireSession(req, conn),
          };
          return serializeValue(await handler(context, params));
        }
        throw new CommandError("unknown_command", `Unknown command '${req.command}'`);
      }
    }
}
