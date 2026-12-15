/**
 * perf script output parser
 *
 * `perf script` prints one block per sample, leaf frame first:
 *
 *   app  477  6832.660184:  1 cycles:Pu:
 *       ff022b053908 [unknown] (/usr/lib64/libc.so.6)
 *       ff022b050d54 __snprintf+0x84 (/usr/lib64/libc.so.6)
 *             400770 main+0x2c (/tmp/app)
 *
 * Folded mode reverses each stack to root -> leaf and merges identical
 * stacks into `a;b;c <count>` lines that `flame.render` can consume
 * directly. Raw mode keeps the parsed event samples.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { ScriptExport } from "../../types/index.js";

const EVENT_LINE = /^\s*(\S+)\s+(\d+)\s+([\d.]+):\s+(\d+)\s+(\S+):\s*$/;
const FRAME_LINE = /^\s+([0-9a-f]+)\s+(.+?)\s+\((.+)\)\s*$/;
const MAX_RAW_EVENTS = 20;

interface SampleEvent {
  comm: string;
  pid: number;
  timeMs: number;
  period: number;
  event: string;
  stack: string[];
}

function frameSymbol(symbol: string): string {
  const trimmed = symbol.trim();
  if (trimmed === "" || trimmed === "[unknown]") {
    return "[unknown]";
  }
  return trimmed;
}

/** Parse `perf script` text into a ScriptExport */
export function parsePerfScript(
  output: string,
  options: { durationMs?: number; mode?: "raw" | "folded" } = {},
): ScriptExport {
  const events: SampleEvent[] = [];
  let current: SampleEvent | undefined;

  for (const rawLine of output.split(/\r?\n/)) {
    const header = EVENT_LINE.exec(rawLine);
    if (header !== null) {
      const pid = Number.parseInt(header[2] ?? "0", 10);
      const timeSec = Number.parseFloat(header[3] ?? "0");
      const period = Number.parseInt(header[4] ?? "0", 10);
      current = {
        comm: (header[1] ?? "").trim(),
        pid: Number.isNaN(pid) ? 0 : pid,
        timeMs: Number.isNaN(timeSec) ? 0 : Math.round(timeSec * 1000),
        period: Number.isNaN(period) ? 0 : period,
        event: (header[5] ?? "").trim(),
        stack: [],
      };
      events.push(current);
      continue;
    }
    if (current === undefined) {
      continue;
    }
    const frame = FRAME_LINE.exec(rawLine);
    if (frame !== null) {
      const symbol = frameSymbol(frame[2] ?? "");
      if (symbol !== "") {
        current.stack.push(symbol);
      }
    }
  }

  if (events.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse perf script output: no samples found",
      [
        "Verify the perf.data file contains samples and readable symbols.",
        "Re-record with `perf record -g`.",
      ],
    );
  }

  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.stack.length === 0) {
      continue;
    }
    // perf script lists leaf first; folded stacks expect root first.
    const folded = [...event.stack].reverse().join(";");
    counts.set(folded, (counts.get(folded) ?? 0) + 1);
  }

  if (counts.size === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse perf script output: samples have no stack frames",
      ["Re-record with call graphs enabled (`perf record -g`)."],
    );
  }

  const foldedStacks = [...counts.entries()]
    .map(([stack, count]) => `${stack} ${count}`)
    .sort((a, b) => {
      const left = Number.parseInt(a.slice(a.lastIndexOf(" ") + 1), 10);
      const right = Number.parseInt(b.slice(b.lastIndexOf(" ") + 1), 10);
      return right - left;
    });

  const mode = options.mode ?? "folded";
  // One perf script event is one sample; `period` is the counter weight, not
  // the sample count, so keep the two separate.
  const sampleCount = events.length;

  return {
    tool: "perf",
    durationMs: options.durationMs ?? 0,
    mode,
    eventCount: events.length,
    sampleCount,
    foldedStacks,
    ...(mode === "raw"
      ? {
          events: events.slice(0, MAX_RAW_EVENTS).map((event) => ({
            ...event,
            stack: [...event.stack],
          })),
        }
      : {}),
  };
}