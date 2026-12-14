/**
 * Daemon-hosted perf commands
 *
 * Registers perfRun / perfResolveTarget / perfArtifact / perfWatch* with the
 * IPC command registry. Imported by the daemon process entry point; the core
 * daemon server does not depend on the perf domain.
 */

import crypto from "node:crypto";
import { IpcCommandError, registerIpcCommand, registerIpcExtension } from "../ipc/commands.js";
import type { IpcCommandContext, IpcCommandSession } from "../ipc/commands.js";
import { getPerfTool } from "./index.js";
import { TargetResolver } from "./target/index.js";
import { assertValidWatchAlerts, normalizeWatchSignals, runWatch } from "./observe/watch.js";
import type { ToolRequest } from "./interface.js";
import type { Degradation, PerfTarget, PerfTargetHint } from "./types/index.js";
import type { TimelinePoint } from "./diagnostics/diagnose.js";
import type { WatchAlert } from "./observe/watch.js";

/** Server-side continuous sampling state */
interface PerfWatchSession {
  id: string;
  target: PerfTarget;
  signals: string[];
  intervalMs: number;
  durationMs: number;
  maxPoints: number;
  alerts: string[];
  points: TimelinePoint[];
  alertsFired: WatchAlert[];
  degradations: Degradation[];
  done: boolean;
  cancelled: boolean;
  reason: string;
  startedAt: number;
  lastAccessAt: number;
  doneAt?: number;
  abort: AbortController;
  task: Promise<void>;
}

/** Upper bound for concurrent watch sessions so polling cannot grow memory */
const MAX_WATCH_SESSIONS = 64;

/** Completed watch sessions older than this are evicted on next access */
const WATCH_DONE_TTL_MS = 60_000;

const WATCH_STATE_KEY = "perf.watchSessions";

function watchSessionsFor(
  context: IpcCommandContext,
): Map<string, PerfWatchSession> {
  const existing = context.state.get(WATCH_STATE_KEY);
  if (existing instanceof Map) {
    return existing as Map<string, PerfWatchSession>;
  }
  const created = new Map<string, PerfWatchSession>();
  context.state.set(WATCH_STATE_KEY, created);
  return created;
}

function watchSessionsFromState(
  state: ReadonlyMap<string, unknown>,
): Map<string, PerfWatchSession> | undefined {
  const existing = state.get(WATCH_STATE_KEY);
  return existing instanceof Map
    ? (existing as Map<string, PerfWatchSession>)
    : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read a profiling artifact. Only known artifact extensions are served,
 * bounded by maxBytes.
 */
async function readPerfArtifact(
  remotePath: string,
  maxBytes: number,
): Promise<{ path: string; bytes: number; base64: string }> {
  if (remotePath.trim() === "") {
    throw new IpcCommandError("invalid_input", "Artifact path cannot be empty");
  }
  const { default: fs } = await import("node:fs/promises");
  const { default: path } = await import("node:path");
  const resolved = path.resolve(remotePath);
  const ext = path.extname(resolved).toLowerCase();
  const allowedExts = [".hprof", ".jfr", ".pprof", ".data", ".collapsed", ".folded", ".json", ".trace", ".heapsnapshot", ".cpuprofile"];
  const basename = path.basename(resolved).toLowerCase();
  const known =
    allowedExts.includes(ext) ||
    basename.includes("perf.data") ||
    basename.includes("massif") ||
    basename.includes("callgrind") ||
    basename.includes("cachegrind") ||
    basename.includes("heaptrack");
  if (!known) {
    throw new IpcCommandError(
      "forbidden",
      `Artifact type is not served: ${remotePath}`,
    );
  }
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new IpcCommandError("not_found", `Artifact not found: ${remotePath}`);
  }
  if (stat.size > maxBytes) {
    throw new IpcCommandError(
      "too_large",
      `Artifact is ${stat.size} bytes, above the ${maxBytes} byte limit`,
    );
  }
  const content = await fs.readFile(resolved);
  const slice = content.subarray(0, maxBytes);
  return {
    path: resolved,
    bytes: slice.byteLength,
    base64: Buffer.from(slice).toString("base64"),
  };
}

function sweepExpiredWatches(
  watchSessions: Map<string, PerfWatchSession>,
  exceptId?: string,
): void {
  const now = Date.now();
  for (const [id, session] of watchSessions) {
    if (id === exceptId || !session.done) {
      continue;
    }
    const doneAt = session.doneAt ?? session.startedAt;
    if (now - doneAt > WATCH_DONE_TTL_MS) {
      watchSessions.delete(id);
    }
  }
}

function parseWatchTarget(
  raw: unknown,
): { pid?: number; port?: number; name?: string; runtime?: string; remote?: boolean; sessionId?: string } | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const candidate = raw as {
    pid?: unknown;
    port?: unknown;
    name?: unknown;
    runtime?: unknown;
    remote?: unknown;
    sessionId?: unknown;
  };
  const runtime = typeof candidate.runtime === "string" ? candidate.runtime : undefined;
  const remote = typeof candidate.remote === "boolean" ? candidate.remote : undefined;
  const sessionId = typeof candidate.sessionId === "string" ? candidate.sessionId : undefined;
  if (typeof candidate.pid === "number" && Number.isInteger(candidate.pid)) {
    return { pid: candidate.pid, ...(runtime === undefined ? {} : { runtime }), ...(remote === undefined ? {} : { remote }), ...(sessionId === undefined ? {} : { sessionId }) };
  }
  if (typeof candidate.port === "number" && Number.isInteger(candidate.port)) {
    return { port: candidate.port, ...(runtime === undefined ? {} : { runtime }), ...(sessionId === undefined ? {} : { sessionId }) };
  }
  if (typeof candidate.name === "string" && candidate.name.trim() !== "") {
    return { name: candidate.name, ...(runtime === undefined ? {} : { runtime }), ...(sessionId === undefined ? {} : { sessionId }) };
  }
  return undefined;
}

async function resolvePerfTargetHint(
  session: IpcCommandSession,
): Promise<PerfTarget | null> {
  const fn = (session.client as Record<string, unknown>)["resolvePerfTargetHint"];
  if (typeof fn !== "function") {
    return null;
  }
  const hint =
    (await (fn as () => Promise<PerfTargetHint | null>).call(session.client)) ??
    null;
  if (hint === null) {
    return null;
  }
  return new TargetResolver().resolveFromHint(hint, { sessionId: session.id });
}

async function resolveWatchTarget(
  context: IpcCommandContext,
  params: Record<string, unknown>,
): Promise<PerfTarget> {
  const direct = parseWatchTarget(params["target"]);
  if (direct !== undefined) {
    const resolver = new TargetResolver();
    const runtime = direct.runtime as PerfTarget["runtime"] | undefined;
    const extras = {
      ...(runtime === undefined ? {} : { runtime }),
      ...(direct.sessionId === undefined ? {} : { sessionId: direct.sessionId }),
    };
    try {
      if (direct.pid !== undefined) {
        if (direct.pid <= 0) {
          throw new IpcCommandError("invalid_input", "Watch target PID must be positive");
        }
        return await resolver.byPid(direct.pid, extras);
      }
      if (direct.port !== undefined) {
        if (direct.port <= 0) {
          throw new IpcCommandError("invalid_input", "Watch target port must be positive");
        }
        return await resolver.byPort(direct.port, extras);
      }
      if (direct.name !== undefined) {
        return await resolver.byName(direct.name, extras);
      }
    } catch (error) {
      if (error instanceof IpcCommandError) {
        throw error;
      }
      throw new IpcCommandError("invalid_input", messageOf(error));
    }
  }
  if (context.sessionId !== undefined) {
    try {
      const session = context.requireSession();
      const target = await resolvePerfTargetHint(session);
      if (target !== null) {
        return target;
      }
    } catch (error) {
      if (error instanceof IpcCommandError) {
        throw error;
      }
    }
  }
  throw new IpcCommandError(
    "invalid_input",
    "perfWatchStart requires a target with pid, port or name, or a session with a perf hint",
  );
}

async function startPerfWatch(
  context: IpcCommandContext,
  params: Record<string, unknown>,
): Promise<{ watchId: string }> {
  const watchSessions = watchSessionsFor(context);
  const target = await resolveWatchTarget(context, params);
  let signals: string[];
  let alerts: string[];
  try {
    signals = normalizeWatchSignals(params["signals"]);
    alerts = assertValidWatchAlerts(params["alerts"]);
  } catch (error) {
    throw new IpcCommandError("invalid_input", messageOf(error));
  }
  const intervalMs = typeof params["intervalMs"] === "number" ? params["intervalMs"] : 1000;
  const durationMs = typeof params["durationMs"] === "number" ? params["durationMs"] : 60_000;
  const maxPoints = typeof params["maxPoints"] === "number" ? params["maxPoints"] : 10_000;
  const rawConfig = params["config"];
  const config =
    typeof rawConfig === "object" && rawConfig !== null
      ? (rawConfig as Record<string, unknown>)
      : undefined;
  if (!Number.isFinite(intervalMs) || intervalMs < 500) {
    throw new IpcCommandError("invalid_input", "Watch interval must be at least 500ms");
  }
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 10 * 60_000) {
    throw new IpcCommandError("invalid_input", "Watch duration must be 10 minutes or less");
  }
  if (!Number.isInteger(maxPoints) || maxPoints <= 0 || maxPoints > 10_000) {
    throw new IpcCommandError("invalid_input", "Watch maxPoints must be between 1 and 10000");
  }
  sweepExpiredWatches(watchSessions);
  if (watchSessions.size >= MAX_WATCH_SESSIONS) {
    for (const [id, existing] of watchSessions) {
      if (existing.done) {
        watchSessions.delete(id);
        break;
      }
    }
    if (watchSessions.size >= MAX_WATCH_SESSIONS) {
      throw new IpcCommandError("too_many_watches", "Too many concurrent watch sessions");
    }
  }
  const watchId = crypto.randomUUID();
  const abort = new AbortController();
  const now = Date.now();
  const session: PerfWatchSession = {
    id: watchId,
    target,
    signals,
    intervalMs,
    durationMs,
    maxPoints,
    alerts,
    points: [],
    alertsFired: [],
    degradations: [],
    done: false,
    cancelled: false,
    reason: "running",
    startedAt: now,
    lastAccessAt: now,
    abort,
    task: Promise.resolve(),
  };
  watchSessions.set(watchId, session);
  session.task = (async () => {
    try {
      const result = await runWatch(target, {
        signals,
        intervalMs,
        durationMs,
        maxPoints,
        alerts,
        ...(config === undefined ? {} : { config }),
        signal: abort.signal,
        onPoint: (point) => {
          session.points.push(point);
        },
      });
      session.alertsFired = result.alerts;
      session.degradations = result.degradations;
      session.cancelled = result.cancelled;
      session.reason = result.reason ?? (result.cancelled ? "cancelled" : "completed");
    } catch (error) {
      session.degradations.push({
        capability: "watch",
        reason: messageOf(error),
      });
      if (session.reason === "running") {
        session.reason = "failed";
      }
    } finally {
      session.done = true;
      session.doneAt = Date.now();
      session.lastAccessAt = session.doneAt;
      if (session.cancelled && session.reason !== "cancelled") {
        session.reason = "cancelled";
      }
      if (session.reason === "running") {
        session.reason = session.cancelled ? "cancelled" : "completed";
      }
    }
  })();
  return { watchId };
}

function pollPerfWatch(
  context: IpcCommandContext,
  params: Record<string, unknown>,
): {
  points: Array<{ seq: number; point: TimelinePoint }>;
  alerts: WatchAlert[];
  degradations: Degradation[];
  done: boolean;
  cancelled: boolean;
  reason: string;
} {
  const watchId = String(params["watchId"] ?? "");
  const afterSeq = Number(params["afterSeq"] ?? 0) || 0;
  const watchSessions = watchSessionsFor(context);
  sweepExpiredWatches(watchSessions, watchId);
  const session = watchSessions.get(watchId);
  if (session === undefined) {
    throw new IpcCommandError("not_found", `Watch session '${watchId}' not found`);
  }
  session.lastAccessAt = Date.now();
  const points: Array<{ seq: number; point: TimelinePoint }> = [];
  for (let index = 0; index < session.points.length; index++) {
    const seq = index + 1;
    if (seq > afterSeq) {
      const point = session.points[index];
      if (point !== undefined) {
        points.push({ seq, point });
      }
    }
  }
  return {
    points,
    alerts: [...session.alertsFired],
    degradations: [...session.degradations],
    done: session.done,
    cancelled: session.cancelled,
    reason: session.reason,
  };
}

function stopPerfWatch(
  context: IpcCommandContext,
  params: Record<string, unknown>,
): {
  stopped: boolean;
  done: boolean;
  cancelled: boolean;
} {
  const watchId = String(params["watchId"] ?? "");
  const watchSessions = watchSessionsFor(context);
  sweepExpiredWatches(watchSessions, watchId);
  const session = watchSessions.get(watchId);
  if (session === undefined) {
    throw new IpcCommandError("not_found", `Watch session '${watchId}' not found`);
  }
  session.lastAccessAt = Date.now();
  if (!session.done) {
    session.cancelled = true;
    session.reason = "cancelled";
    try {
      session.abort.abort();
    } catch {
      // Abort is best effort
    }
  }
  return { stopped: true, done: session.done, cancelled: session.cancelled };
}

registerIpcCommand("perfResolveTarget", async (context) => {
  const session = context.requireSession();
  const fn = (session.client as Record<string, unknown>)["resolvePerfTargetHint"];
  if (typeof fn !== "function") {
    throw new IpcCommandError(
      "unsupported_operation",
      "This session does not expose a perf target hint",
    );
  }
  const hint =
    (await (fn as () => Promise<PerfTargetHint | null>).call(session.client)) ??
    null;
  if (hint === null) {
    return null;
  }
  return new TargetResolver().resolveFromHint(hint, { sessionId: session.id });
});

registerIpcCommand("perfRun", async (context, params) => {
  const toolName = String(params["tool"] ?? "");
  const tool = getPerfTool(toolName);
  if (tool === undefined) {
    throw new IpcCommandError("tool_not_found", `Unknown perf tool '${toolName}'`);
  }
  const rawArgs = params["args"];
  const args = Array.isArray(rawArgs) ? rawArgs.map((arg) => String(arg)) : [];
  const rawOptions = params["options"];
  const toolOptions =
    typeof rawOptions === "object" && rawOptions !== null
      ? (rawOptions as Record<string, unknown>)
      : {};

  let target: PerfTarget | undefined;
  if (context.sessionId !== undefined) {
    try {
      const session = context.requireSession();
      const resolved = await resolvePerfTargetHint(session);
      if (resolved !== null) {
        target = resolved;
      }
    } catch {
      target = undefined;
    }
  }

  const request: ToolRequest = {
    args,
    ...(target === undefined ? {} : { target }),
    ...(typeof toolOptions["timeout"] === "number"
      ? { timeout: toolOptions["timeout"] }
      : {}),
    ...(typeof toolOptions["allowDestructive"] === "boolean"
      ? { allowDestructive: toolOptions["allowDestructive"] }
      : {}),
    ...(typeof toolOptions["rawArgs"] === "boolean"
      ? { rawArgs: toolOptions["rawArgs"] }
      : {}),
    ...(typeof toolOptions["maxOutputBytes"] === "number"
      ? { maxOutputBytes: toolOptions["maxOutputBytes"] }
      : {}),
  };
  return tool.run(request);
});

registerIpcCommand("perfArtifact", async (_context, params) => {
  const remotePath = String(params["path"] ?? "");
  const maxBytes =
    typeof params["maxBytes"] === "number"
      ? params["maxBytes"]
      : 32 * 1024 * 1024;
  return readPerfArtifact(remotePath, maxBytes);
});

registerIpcCommand("perfWatchStart", async (context, params) => {
  return startPerfWatch(context, params);
});

registerIpcCommand("perfWatchPoll", async (context, params) => {
  return pollPerfWatch(context, params);
});

registerIpcCommand("perfWatchStop", async (context, params) => {
  return stopPerfWatch(context, params);
});

registerIpcExtension({
  name: "watchSessions",
  status: (state) => {
    const sessions = watchSessionsFromState(state);
    return {
      count: sessions?.size ?? 0,
      running: sessions === undefined
        ? 0
        : [...sessions.values()].filter((entry) => !entry.done).length,
      ids: sessions === undefined ? [] : [...sessions.keys()],
    };
  },
  hasActiveWork: (state) => {
    const sessions = watchSessionsFromState(state);
    return sessions !== undefined
      ? [...sessions.values()].some((entry) => !entry.done)
      : false;
  },
  shutdown: async (state) => {
    const sessions = watchSessionsFromState(state);
    if (sessions === undefined) {
      return;
    }
    for (const session of sessions.values()) {
      try {
        session.abort.abort();
      } catch {
        // Best effort watch teardown
      }
    }
    for (const session of sessions.values()) {
      try {
        await session.task;
      } catch {
        // Watch tasks never reject; guard anyway
      }
    }
    sessions.clear();
  },
});
