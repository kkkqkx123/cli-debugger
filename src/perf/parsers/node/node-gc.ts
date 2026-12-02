/**
 * Node --trace-gc log parser
 *
 * Parses lines such as:
 * `[134568:0x...]  26 ms: Scavenge 4.8 (5.4) -> 3.9 (5.6) MB, ... 3.89 / 0.00 ms ...`
 * into structured GC pause events.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { GcEvent } from "../../types/index.js";

const GC_LINE =
  /\[\d+:0x[0-9a-fA-F]+\]\s+(\d+)\s*ms:\s*(\S+)\s+([\d.]+)\s*\([^)]*\)\s*->\s*([\d.]+)\s*\([^)]*\)\s*MB.*?([\d.]+)\s*\/\s*([\d.]+)\s*ms/i;

function toType(raw: string): GcEvent["type"] {
  const lower = raw.toLowerCase();
  if (lower.includes("scavenge")) {
    return "Scavenge";
  }
  if (lower.includes("marksweep") || lower.includes("mark-sweep")) {
    return "MarkSweepCompact";
  }
  if (lower.includes("incremental")) {
    return "IncrementalMarking";
  }
  return "Other";
}

/** Parse --trace-gc stderr text into GC events */
export function parseNodeGcLog(output: string): GcEvent[] {
  const events: GcEvent[] = [];
  for (const line of output.split("\n")) {
    const match = GC_LINE.exec(line);
    if (match === null) {
      continue;
    }
    const timestamp = Number.parseFloat(match[1] ?? "");
    const heapBeforeMb = Number.parseFloat(match[3] ?? "");
    const heapAfterMb = Number.parseFloat(match[4] ?? "");
    const pauseMs = Number.parseFloat(match[5] ?? "");
    if (
      Number.isNaN(timestamp) ||
      Number.isNaN(heapBeforeMb) ||
      Number.isNaN(heapAfterMb) ||
      Number.isNaN(pauseMs)
    ) {
      continue;
    }
    events.push({
      timestamp,
      type: toType(match[2] ?? ""),
      pauseMs,
      heapBeforeMb,
      heapAfterMb,
    });
  }
  if (events.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse Node GC log: no GC events found",
      [
        "Run node with --trace-gc and capture stderr.",
        "Check that the log was captured completely.",
      ],
    );
  }
  return events;
}

/** Summarize GC pause statistics */
export function summarizeNodeGc(events: GcEvent[]): {
  count: number;
  totalPauseMs: number;
  maxPauseMs: number;
  avgPauseMs: number;
} {
  if (events.length === 0) {
    return { count: 0, totalPauseMs: 0, maxPauseMs: 0, avgPauseMs: 0 };
  }
  const totalPauseMs = events.reduce((sum, event) => sum + event.pauseMs, 0);
  return {
    count: events.length,
    totalPauseMs,
    maxPauseMs: Math.max(...events.map((event) => event.pauseMs)),
    avgPauseMs: totalPauseMs / events.length,
  };
}
