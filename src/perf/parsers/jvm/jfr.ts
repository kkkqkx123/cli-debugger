/**
 * JFR print --json output parser
 *
 * Consumes `jfr print --json <file>` (JDK 14+) event arrays and aggregates
 * GC pauses, compilations, thread counts and exceptions into a JfrSummary.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { JfrSummary } from "../../types/index.js";

interface JfrEvent {
  type?: string;
  eventType?: string;
  startTime?: string;
  endTime?: string;
  duration?: string | number;
  eventThread?: unknown;
  stackTrace?: unknown;
  [key: string]: unknown;
}

interface JfrDocument {
  recording?: { startTime?: string; stopTime?: string; events?: JfrEvent[] };
  recordingEvents?: JfrEvent[];
  events?: JfrEvent[];
}

function toMs(duration: unknown): number {
  if (typeof duration === "number") {
    return duration;
  }
  if (typeof duration !== "string") {
    return 0;
  }
  const match = /^PT([\d.]+)S$/i.exec(duration.trim());
  if (match !== null) {
    const value = Number.parseFloat(match[1] ?? "0");
    return Number.isNaN(value) ? 0 : value * 1000;
  }
  const nanos = /^(\d+)\s*ns$/i.exec(duration.trim());
  if (nanos !== null) {
    return Number.parseInt(nanos[1] ?? "0", 10) / 1e6;
  }
  const value = Number.parseFloat(duration);
  return Number.isNaN(value) ? 0 : value;
}

function eventName(event: JfrEvent): string {
  const raw = String(event.type ?? event.eventType ?? "");
  return raw.toLowerCase();
}

function isGcEvent(name: string): boolean {
  return name.includes("garbagecollection") || name.includes("gcpause");
}

function isCompilation(name: string): boolean {
  return name.includes("compilation");
}

function isThreadEvent(name: string): boolean {
  return (
    name.includes("threadpark") ||
    name.includes("threadstart") ||
    name.includes("threadend") ||
    name.includes("threadsleep") ||
    name.includes("monitorenter") ||
    name.includes("javathreadstatistics")
  );
}

function isException(name: string): boolean {
  return name.includes("exception") && !name.includes("error");
}

/** Parse `jfr print --json` text into a JfrSummary */
export function parseJfrJson(
  output: string,
  options: { file?: string; durationMs?: number } = {},
): JfrSummary {
  let document: JfrDocument;
  try {
    document = JSON.parse(output) as JfrDocument;
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse JFR JSON: invalid JSON",
      ["Run jfr print --json on a valid .jfr file (JDK 14+)."],
      { cause: error },
    );
  }

  const events =
    document.recording?.events ??
    document.recordingEvents ??
    document.events ??
    [];
  if (!Array.isArray(events)) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse JFR JSON: no events array found",
      ["Run jfr print --json on a valid .jfr file (JDK 14+)."],
    );
  }

  let gcCount = 0;
  let totalPauseMs = 0;
  let maxPauseMs = 0;
  let totalCompileMs = 0;
  const compileByMethod = new Map<string, number>();
  let maxThreadCount = 0;
  let blockedEvents = 0;
  const exceptions = new Map<string, number>();

  let earliest = Number.POSITIVE_INFINITY;
  let latest = 0;
  for (const event of events) {
    const values =
      typeof event["values"] === "object" && event["values"] !== null
        ? (event["values"] as Record<string, unknown>)
        : undefined;
    const lookup = (key: string): unknown =>
      event[key] ?? values?.[key];
    const startTime = lookup("startTime");
    if (typeof startTime === "string") {
      const parsed = Date.parse(startTime);
      if (!Number.isNaN(parsed)) {
        earliest = Math.min(earliest, parsed);
        latest = Math.max(latest, parsed);
      }
    }
    const name = eventName(event);
    if (name === "") {
      continue;
    }
    const durationMs = toMs(lookup("duration"));
    if (isGcEvent(name)) {
      gcCount += 1;
      totalPauseMs += durationMs;
      maxPauseMs = Math.max(maxPauseMs, durationMs);
      continue;
    }
    if (isCompilation(name)) {
      totalCompileMs += durationMs;
      const method = String(
        lookup("method") ?? lookup("methodName") ?? lookup("compileId") ?? "unknown",
      );
      compileByMethod.set(method, (compileByMethod.get(method) ?? 0) + durationMs);
      continue;
    }
    if (isThreadEvent(name)) {
      blockedEvents +=
        name.includes("park") || name.includes("sleep") || name.includes("monitor") ? 1 : 0;
      const count = Number(lookup("activeCount") ?? lookup("threadCount") ?? 0);
      if (!Number.isNaN(count) && count > maxThreadCount) {
        maxThreadCount = count;
      }
      continue;
    }
    if (isException(name)) {
      const thrown = lookup("thrownClass");
      const thrownName =
        typeof thrown === "object" && thrown !== null
          ? String((thrown as Record<string, unknown>)["name"] ?? "Exception")
          : undefined;
      const type = String(
        thrownName ?? lookup("exceptionClass") ?? lookup("message") ?? "Exception",
      );
      exceptions.set(type, (exceptions.get(type) ?? 0) + 1);
    }
  }

  const start = document.recording?.startTime;
  const stop = document.recording?.stopTime;
  let durationMs = options.durationMs ?? 0;
  if (durationMs === 0 && typeof start === "string" && typeof stop === "string") {
    const delta = Date.parse(stop) - Date.parse(start);
    if (!Number.isNaN(delta) && delta >= 0) {
      durationMs = delta;
    }
  }
  if (durationMs === 0 && earliest !== Number.POSITIVE_INFINITY && latest > earliest) {
    durationMs = latest - earliest;
  }

  return {
    file: options.file ?? "",
    durationMs,
    gc: { count: gcCount, totalPauseMs, maxPauseMs },
    compilation: {
      totalMs: totalCompileMs,
      hotMethods: [...compileByMethod.entries()]
        .map(([method, compileMs]) => ({ method, compileMs }))
        .sort((a, b) => b.compileMs - a.compileMs)
        .slice(0, 20),
    },
    threads: { maxThreadCount, blockedEvents },
    exceptions: [...exceptions.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 20),
  };
}
