/**
 * Xdebug function-trace (.xt) parser
 *
 * Xdebug writes tab-separated trace files when xdebug.mode=trace. The
 * column layout drifted across versions (file format 2 vs 4), so this
 * parser detects the numeric column block (time, memory) after the
 * level/entry pair and resolves the function name from the first string
 * column after it. Open/close entries are paired on a stack to build
 * inclusive and self time per function.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CallProfile } from "../../types/index.js";

interface OpenFrame {
  func: string;
  startTime: number;
}

interface FunctionStats {
  function: string;
  inclusiveMs: number;
  selfMs: number;
  calls: number;
}

function isNumeric(value: string): boolean {
  return /^-?\d+(?:\.\d+)?$/.test(value.trim());
}

interface TraceRow {
  level: number;
  entry: number;
  time: number;
  func?: string;
}

function parseRow(line: string, timeIndex: number, nameIndex: number): TraceRow | undefined {
  const cols = line.split("\t");
  if (cols.length < 4) {
    return undefined;
  }
  const level = Number.parseInt(cols[0] ?? "", 10);
  const entry = Number.parseInt(cols[1] ?? "", 10);
  if (Number.isNaN(level) || Number.isNaN(entry) || (entry !== 0 && entry !== 1)) {
    return undefined;
  }
  const time = Number.parseFloat(cols[timeIndex] ?? "");
  const func = cols[nameIndex]?.trim();
  if (Number.isNaN(time)) {
    return undefined;
  }
  return {
    level,
    entry,
    time,
    ...(func !== undefined && func !== "" ? { func } : {}),
  } satisfies TraceRow;
}

/** Detect the column layout of a trace row block and parse rows */
function parseRows(content: string): { rows: TraceRow[]; timeIndex: number } {
  const lines = content.split(/\r?\n/);
  const dataLines = lines.filter((line) => {
    const cols = line.split("\t");
    if (cols.length < 4) {
      return false;
    }
    return isNumeric(cols[0] ?? "") && ["0", "1"].includes((cols[1] ?? "").trim());
  });
  if (dataLines.length === 0) {
    return { rows: [], timeIndex: 2 };
  }
  const probe = dataLines[0]?.split("\t") ?? [];
  // Format 2: level, entry, time, memory, name...
  // Format 4: level, entry, position, time, memory, name...
  // Both put numbers in columns 2..3, so the layout is detected from the
  // first non-numeric column: in format 4 column 4 is still memory.
  const timeIndex = isNumeric(probe[4] ?? "") ? 3 : 2;
  const rows: TraceRow[] = [];
  for (const line of dataLines) {
    const row = parseRow(line, timeIndex, timeIndex + 2);
    if (row !== undefined) {
      rows.push(row);
    }
  }
  return { rows, timeIndex };
}

/** Parse an Xdebug trace file into a CallProfile */
export function parseXdebugTrace(
  content: string,
  options: { file?: string } = {},
): CallProfile {
  const source = options.file ?? "Xdebug trace";
  const trimmed = content.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is empty`,
      ["Run the PHP command with XDEBUG_MODE=trace to produce a .xt file."],
    );
  }
  const { rows } = parseRows(content);
  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No trace rows found in ${source}`,
      [
        "Xdebug trace output differs across versions; check xdebug.trace_format=1.",
        "Keep the raw .xt artifact for inspection.",
      ],
    );
  }

  const stats = new Map<string, FunctionStats>();
  const stack: OpenFrame[] = [];
  for (const row of rows) {
    if (row.entry === 0) {
      if (row.func !== undefined) {
        stack.push({ func: row.func, startTime: row.time });
      } else {
        // Open row without a resolvable name; keep stack depth consistent.
        stack.push({ func: "<anonymous>", startTime: row.time });
      }
      continue;
    }
    const open = stack.pop();
    if (open === undefined) {
      continue;
    }
    const inclusive = Math.max(0, (row.time - open.startTime) * 1000);
    const existing = stats.get(open.func) ?? {
      function: open.func,
      inclusiveMs: 0,
      selfMs: 0,
      calls: 0,
    };
    existing.calls += 1;
    existing.inclusiveMs += inclusive;
    const parent = stack[stack.length - 1];
    if (parent !== undefined) {
      const parentStats = stats.get(parent.func) ?? {
        function: parent.func,
        inclusiveMs: 0,
        selfMs: 0,
        calls: 0,
      };
      parentStats.selfMs -= inclusive;
      stats.set(parent.func, parentStats);
    }
    existing.selfMs += inclusive;
    stats.set(open.func, existing);
  }

  const functions = [...stats.values()]
    .map((entry) => ({
      function: entry.function,
      inclusiveMs: Number(entry.inclusiveMs.toFixed(3)),
      selfMs: Number(Math.max(0, entry.selfMs).toFixed(3)),
      calls: entry.calls,
    }))
    .sort((a, b) => b.inclusiveMs - a.inclusiveMs)
    .slice(0, 200);
  if (functions.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No function calls resolved in ${source}`,
      [
        "The trace may only contain open rows without returns.",
        "Check xdebug.trace_format and xdebug.collect_return settings.",
      ],
    );
  }
  return { tool: "xdebug-trace", functions };
}
