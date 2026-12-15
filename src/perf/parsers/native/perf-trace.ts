/**
 * perf trace output parser
 *
 * `perf trace -p <pid>` prints one line per syscall with the call duration
 * in milliseconds:
 *
 *    0.123 ( 0.005 ms): app/477 openat(dfd: CWD, ...) = 3
 *    0.456 ( 0.001 ms): app/477 read(fd: 3, ...) = 512
 *
 * Rows are aggregated per syscall and kept as a timeline so callers can see
 * ordering (unlike `strace -c`, which only reports totals). Lines without a
 * duration (`... [continued]:`) are skipped.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { TraceTimeline } from "../../types/index.js";

const TRACE_LINE =
  /^\s*([\d.]+)\s+\(\s*([\d.]+)\s+ms\s*\):\s+(\S+)\/(\d+)\s+([\w.]+)\((.*)\)\s*(?:=\s*(.*))?$/;
const MAX_TIMELINE_EVENTS = 100;

/** Parse `perf trace` text into a TraceTimeline */
export function parsePerfTrace(
  output: string,
  options: { durationMs?: number } = {},
): TraceTimeline {
  const events: TraceTimeline["events"] = [];
  const aggregate = new Map<
    string,
    { count: number; errors: number; totalMs: number }
  >();

  for (const rawLine of output.split(/\r?\n/)) {
    const row = TRACE_LINE.exec(rawLine);
    if (row === null) {
      continue;
    }
    const timeMs = Number.parseFloat(row[1] ?? "0");
    const durationMs = Number.parseFloat(row[2] ?? "0");
    const comm = (row[3] ?? "").trim();
    const pid = Number.parseInt(row[4] ?? "0", 10);
    const syscall = (row[5] ?? "").trim();
    const result = (row[7] ?? "").trim();
    if (Number.isNaN(durationMs) || syscall === "") {
      continue;
    }
    const failed = /^-\d+/.test(result);
    events.push({
      timeMs: Number.isNaN(timeMs) ? 0 : timeMs,
      comm,
      pid: Number.isNaN(pid) ? 0 : pid,
      syscall,
      durationMs,
      result,
    });
    const entry = aggregate.get(syscall) ?? {
      count: 0,
      errors: 0,
      totalMs: 0,
    };
    entry.count += 1;
    entry.totalMs += durationMs;
    if (failed) {
      entry.errors += 1;
    }
    aggregate.set(syscall, entry);
  }

  if (events.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse perf trace output: no syscall events found",
      [
        "perf trace needs tracefs mounted and CAP_PERFMON (or root).",
        "Verify /sys/kernel/tracing is available, then retry.",
      ],
    );
  }

  const syscalls = [...aggregate.entries()]
    .map(([syscall, entry]) => ({
      syscall,
      count: entry.count,
      errors: entry.errors,
      totalMs: entry.totalMs,
      avgMs: entry.count === 0 ? 0 : entry.totalMs / entry.count,
    }))
    .sort((a, b) => b.totalMs - a.totalMs);

  return {
    tool: "perf",
    durationMs: options.durationMs ?? 0,
    totalCalls: events.length,
    syscalls,
    events: events.slice(0, MAX_TIMELINE_EVENTS),
  };
}