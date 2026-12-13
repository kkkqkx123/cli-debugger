/**
 * JFR event-level parser (jfr print --json, JDK 14+)
 *
 * Extends the JFR summary parser with allocation, socket IO and lock
 * event aggregation. Allocation events carry weights or sizes depending
 * on JDK version and event type; the parser accepts both field spellings
 * so JDK 14 through 21 recordings parse without per-version branches.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { JfrEventsResult } from "../../types/index.js";

interface JfrEvent {
  type?: string;
  eventType?: string;
  startTime?: string;
  endTime?: string;
  duration?: string | number;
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
  const value = Number.parseFloat(duration);
  return Number.isNaN(value) ? 0 : value;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function classLabel(value: unknown): string {
  const record = asRecord(value);
  if (record !== undefined) {
    const name = record["name"];
    if (typeof name === "string" && name.trim() !== "") {
      return name.trim();
    }
    const prefix = record["prefix"];
    if (typeof prefix === "string" && prefix.trim() !== "") {
      return `${prefix.trim()}.unknown`;
    }
  }
  if (typeof value === "string" && value.trim() !== "") {
    return value.trim();
  }
  return "unknown";
}

/** Parse `jfr print --json` output into an event-level aggregation */
export function parseJfrEvents(
  output: string,
  options: { file?: string } = {},
): JfrEventsResult {
  const source = options.file ?? "JFR events";
  const trimmed = output.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} output is empty`,
      ["Run jfr print --json on a valid .jfr file (JDK 14+)."],
    );
  }
  let document: JfrDocument;
  try {
    document = JSON.parse(trimmed) as JfrDocument;
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Failed to parse ${source} JSON: invalid JSON`,
      ["Run jfr print --json on a valid .jfr file (JDK 14+)."],
      { cause: error },
    );
  }

  const events =
    document.recording?.events ?? document.recordingEvents ?? document.events ?? [];
  if (!Array.isArray(events) || events.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No events found in ${source}`,
      ["The recording may be empty; capture with a longer duration."],
    );
  }

  let allocationEvents = 0;
  let allocationBytes = 0;
  const allocByClass = new Map<string, { bytes: number; count: number }>();
  let readBytes = 0;
  let writeBytes = 0;
  let socketEvents = 0;
  const ioByHost = new Map<string, { readBytes: number; writeBytes: number }>();
  let lockEvents = 0;
  let totalLockWaitMs = 0;
  const lockByAddress = new Map<string, { waitMs: number; waiters: number }>();
  const exceptions = new Map<string, number>();

  let earliest = Number.POSITIVE_INFINITY;
  let latest = 0;

  for (const event of events) {
    const values =
      typeof event["values"] === "object" && event["values"] !== null
        ? (event["values"] as Record<string, unknown>)
        : undefined;
    const lookup = (key: string): unknown => event[key] ?? values?.[key];
    const startTime = lookup("startTime");
    if (typeof startTime === "string") {
      const parsed = Date.parse(startTime);
      if (!Number.isNaN(parsed)) {
        earliest = Math.min(earliest, parsed);
        latest = Math.max(latest, parsed);
      }
    }
    const name = String(event.type ?? event.eventType ?? "").toLowerCase();
    if (name === "") {
      continue;
    }

    if (
      name.includes("objectallocationinnewtlab") ||
      name.includes("objectallocationoutsidetlab") ||
      name.includes("objectallocationsample")
    ) {
      const bytes = Number(
        lookup("weight") ?? lookup("allocationSize") ?? lookup("tlabSize") ?? lookup("objectSize") ?? 0,
      );
      const count = Number(lookup("count") ?? 1);
      if (Number.isFinite(bytes) && bytes > 0) {
        allocationEvents += Number.isFinite(count) && count > 0 ? count : 1;
        allocationBytes += bytes;
        const cls = classLabel(lookup("objectClass"));
        const entry = allocByClass.get(cls) ?? { bytes: 0, count: 0 };
        entry.bytes += bytes;
        entry.count += Number.isFinite(count) && count > 0 ? count : 1;
        allocByClass.set(cls, entry);
      }
      continue;
    }

    if (name.includes("socketread") || name.includes("socketwrite")) {
      const isRead = name.includes("socketread");
      const bytes = Number(lookup(isRead ? "bytesRead" : "bytesWritten") ?? 0);
      if (Number.isFinite(bytes) && bytes > 0) {
        socketEvents += 1;
        if (isRead) {
          readBytes += bytes;
        } else {
          writeBytes += bytes;
        }
        const host = String(lookup("host") ?? lookup("address") ?? "unknown");
        const entry = ioByHost.get(host) ?? { readBytes: 0, writeBytes: 0 };
        if (isRead) {
          entry.readBytes += bytes;
        } else {
          entry.writeBytes += bytes;
        }
        ioByHost.set(host, entry);
      }
      continue;
    }

    if (name.includes("javamonitorwait") || name.includes("javamonitorenter")) {
      const waitMs = toMs(lookup("duration"));
      lockEvents += 1;
      totalLockWaitMs += waitMs;
      const address = String(lookup("monitorAddress") ?? lookup("address") ?? "unknown");
      const entry = lockByAddress.get(address) ?? { waitMs: 0, waiters: 0 };
      entry.waitMs += waitMs;
      entry.waiters += 1;
      lockByAddress.set(address, entry);
      continue;
    }

    if (name.includes("exceptionthrow")) {
      const cls = classLabel(lookup("thrownClass") ?? lookup("exceptionClass"));
      exceptions.set(cls, (exceptions.get(cls) ?? 0) + 1);
    }
  }

  let durationMs = 0;
  const start = document.recording?.startTime;
  const stop = document.recording?.stopTime;
  if (typeof start === "string" && typeof stop === "string") {
    const delta = Date.parse(stop) - Date.parse(start);
    if (!Number.isNaN(delta) && delta >= 0) {
      durationMs = delta;
    }
  }
  if (durationMs === 0 && earliest !== Number.POSITIVE_INFINITY && latest > earliest) {
    durationMs = latest - earliest;
  }

  const topSites = [...allocByClass.entries()]
    .map(([objectClass, entry]) => ({ objectClass, bytes: entry.bytes, count: entry.count }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 20);
  const topIo = [...ioByHost.entries()]
    .map(([host, entry]) => ({ host, ...entry }))
    .sort((a, b) => b.readBytes + b.writeBytes - (a.readBytes + a.writeBytes))
    .slice(0, 20);
  const topLocks = [...lockByAddress.entries()]
    .map(([address, entry]) => ({ address, waitMs: Number(entry.waitMs.toFixed(3)), waiters: entry.waiters }))
    .sort((a, b) => b.waitMs - a.waitMs)
    .slice(0, 20);

  if (
    topSites.length === 0 &&
    topIo.length === 0 &&
    topLocks.length === 0 &&
    exceptions.size === 0
  ) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No allocation, socket, lock or exception events found in ${source}`,
      [
        "Record with the profile settings to include allocation and IO events.",
        "Allocation events need JDK 14+ for stable field names.",
      ],
    );
  }

  return {
    file: options.file ?? "",
    durationMs,
    allocations: { totalBytes: allocationBytes, events: allocationEvents, topSites },
    socketIo: { readBytes, writeBytes, events: socketEvents, top: topIo },
    locks: { events: lockEvents, totalWaitMs: Number(totalLockWaitMs.toFixed(3)), top: topLocks },
    exceptions: [...exceptions.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 20),
  };
}
