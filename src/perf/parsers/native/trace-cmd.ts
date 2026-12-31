/**
 * trace-cmd report parser
 *
 * Converts `trace-cmd report` text into a FunctionTrace. Two tracer shapes
 * are understood:
 *
 *   function_graph (nested blocks with timestamps):
 *     <...>-1234 [002] d..1 1000.000000: func_a() {
 *     <...>-1234 [002] d..1 1000.000010:   func_b();
 *     <...>-1234 [002] d..1 1000.000020: }
 *
 *   function (caller -> callee pairs, no duration):
 *     <...>-1234 [002] d..1 1000.000000: func_b <- func_a
 *
 * The parser is a pure function so fixtures can lock the fragile text
 * format; a line that matches nothing is skipped, but if nothing matches
 * at all it raises a guided OutputParseError instead of returning empty.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { FunctionTrace } from "../../types/index.js";

const MAX_FUNCTIONS = 50;

/** One timestamped report line: `... <seconds>: <payload>` */
const LINE = /^\s*\S+\s+\[\d+\]\s+\S+\s+([\d.]+):\s+(.*)$/;
/** function_graph open: `func() {` */
const OPEN = /^([\w.$]+)\(\)\s*\{$/;
/** function_graph leaf: `func();` */
const LEAF = /^([\w.$]+)\(\);$/;
/** function_graph close: a lone closing brace, optionally with a trailing comment */
const CLOSE = /^\}\s*(?:\/\*\s*([\w.$]+)\s*\*\/)?$/;
/** function tracer: `callee <- caller` */
const CALL = /^([\w.$]+)\s*<-\s*[\w.$]+$/;

interface Frame {
  name: string;
  startMs: number;
  childMs: number;
}

interface Aggregate {
  calls: number;
  totalMs: number;
  selfMs: number;
}

/** Parse `trace-cmd report` text into a FunctionTrace */
export function parseTraceCmdReport(
  output: string,
  options: { tracer?: "function" | "function_graph"; durationMs?: number } = {},
): FunctionTrace {
  const aggregates = new Map<string, Aggregate>();
  const stack: Frame[] = [];
  let totalEvents = 0;

  const bump = (name: string, calls: number, totalMs: number, selfMs: number): void => {
    const entry = aggregates.get(name) ?? { calls: 0, totalMs: 0, selfMs: 0 };
    entry.calls += calls;
    entry.totalMs += totalMs;
    entry.selfMs += selfMs;
    aggregates.set(name, entry);
  };

  for (const rawLine of output.split(/\r?\n/)) {
    const match = LINE.exec(rawLine);
    if (match === null) {
      continue;
    }
    const timeMs = Number.parseFloat(match[1] ?? "0") * 1000;
    const payload = (match[2] ?? "").trim();
    if (payload === "") {
      continue;
    }

    const open = OPEN.exec(payload);
    if (open !== null) {
      totalEvents += 1;
      bump(open[1] as string, 1, 0, 0);
      stack.push({ name: open[1] as string, startMs: timeMs, childMs: 0 });
      continue;
    }

    const leaf = LEAF.exec(payload);
    if (leaf !== null) {
      totalEvents += 1;
      bump(leaf[1] as string, 1, 0, 0);
      continue;
    }

    const close = CLOSE.exec(payload);
    if (close !== null) {
      const frame = stack.pop();
      if (frame !== undefined) {
        const durationMs = Math.max(0, timeMs - frame.startMs);
        const selfMs = Math.max(0, durationMs - frame.childMs);
        bump(frame.name, 0, durationMs, selfMs);
        const parent = stack[stack.length - 1];
        if (parent !== undefined) {
          parent.childMs += durationMs;
        }
      }
      continue;
    }

    const call = CALL.exec(payload);
    if (call !== null) {
      totalEvents += 1;
      bump(call[1] as string, 1, 0, 0);
    }
  }

  if (aggregates.size === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse trace-cmd report: no function events found",
      [
        "Verify tracefs is mounted at /sys/kernel/tracing (or /sys/kernel/debug/tracing).",
        "Run trace-cmd as root or with CAP_SYS_ADMIN, then retry.",
        "Confirm the target trajectory through `trace-cmd record -p function_graph`.",
      ],
    );
  }

  const functions = [...aggregates.entries()]
    .map(([name, entry]) => ({
      name,
      calls: entry.calls,
      totalMs: entry.totalMs,
      selfMs: entry.selfMs,
    }))
    .sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls)
    .slice(0, MAX_FUNCTIONS);

  return {
    tool: "trace-cmd",
    tracer: options.tracer ?? "function_graph",
    durationMs: options.durationMs ?? 0,
    totalEvents,
    functions,
  };
}
