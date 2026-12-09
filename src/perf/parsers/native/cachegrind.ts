/**
 * valgrind cachegrind (cg_annotate) output parser
 *
 * Extracts the I/D/LL miss summary plus per-function costs.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CallProfile } from "../../types/index.js";

const SUMMARY_LINE = /^([ID]|LL[a-z]*)\s+(refs|misses|miss rate):\s+([\d,]+)/i;
const FN_ROW =
  /^\s*([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+(.+?)\s*$/;
/** Newer cg_annotate (valgrind 3.21+) section header, e.g. `-- File:function summary` */
const SECTION_HEADER = /^--\s+(.+?)\s*(?:--\s*)?$/;
/** Newer cg_annotate program totals, e.g. `21,133,449 (100.0%)  PROGRAM TOTALS` */
const PROGRAM_TOTALS = /^\s*([\d,]+)\s+(?:\([\d.]+%(?:\s*,\s*[\d.]+%)?\)\s+)?PROGRAM TOTALS/;
/**
 * Newer cg_annotate summary row, e.g. `  21,000,030 (99.4%)  helper`.
 * Group headers (`< ...`) and location-qualified rows (`> ...`) are
 * excluded by the caller so each function is counted exactly once.
 */
const NEW_FN_ROW = /^\s*([\d,]+)\s+(?:\([\d.]+%(?:\s*,\s*[\d.]+%)?\)\s+)?(\S.*?)\s*$/;

function num(raw: string): number {
  const value = Number.parseInt(raw.replace(/,/g, ""), 10);
  return Number.isNaN(value) ? 0 : value;
}

/** Parse cg_annotate text into a CallProfile with cache context */
export function parseCachegrind(output: string): CallProfile & {
  cacheMissRate: number;
} {
  const functions: CallProfile["functions"] = [];
  let refs = 0;
  let misses = 0;

  let inFunctionSummary = false;
  let functionSummaryTaken = false;
  for (const line of output.split("\n")) {
    const header = SECTION_HEADER.exec(line.trim());
    if (header !== null) {
      const title = (header[1] ?? "").toLowerCase();
      // Only the first function summary section is parsed so the
      // File:function and Function:file views are never double counted.
      inFunctionSummary =
        !functionSummaryTaken && title.includes("function summary");
      if (inFunctionSummary) {
        functionSummaryTaken = true;
      }
      continue;
    }
    const totals = PROGRAM_TOTALS.exec(line);
    if (totals !== null) {
      refs += num(totals[1] ?? "0");
      continue;
    }
    if (inFunctionSummary) {
      const trimmed = line.trim();
      // Group headers (`< count file:`) and location-qualified rows
      // (`> count fn:file`) belong to the aggregate views, not leaf costs.
      if (trimmed === "" || trimmed.startsWith("<") || trimmed.startsWith(">")) {
        continue;
      }
      const row = NEW_FN_ROW.exec(line);
      if (row === null) {
        continue;
      }
      const fn = (row[2] ?? "").trim();
      if (fn === "" || /^[-=]+$/.test(fn) || /^Ir_/.test(fn) || /^\S+:$/.test(fn)) {
        continue;
      }
      const cost = num(row[1] ?? "0");
      functions.push({
        function: fn,
        inclusiveMs: cost,
        selfMs: cost,
        calls: 0,
      });
      continue;
    }
    const summary = SUMMARY_LINE.exec(line.trim());
    if (summary !== null) {
      const kind = (summary[2] ?? "").toLowerCase();
      const value = num(summary[3] ?? "0");
      if (kind === "refs") {
        refs += value;
      } else if (kind === "misses") {
        misses += value;
      }
      continue;
    }
    const row = FN_ROW.exec(line);
    if (row === null) {
      continue;
    }
    const fn = (row[9] ?? "").trim();
    if (fn === "" || /^[-=]+$/.test(fn) || /^Ir\b/.test(fn)) {
      continue;
    }
    functions.push({
      function: fn,
      inclusiveMs: num(row[1] ?? "0"),
      selfMs: num(row[2] ?? "0"),
      calls: 0,
    });
  }

  if (functions.length === 0 && refs === 0 && misses === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse cachegrind output: no data found",
      ["Run cg_annotate on a valid cachegrind.out file."],
    );
  }

  functions.sort((a, b) => b.selfMs - a.selfMs);
  return {
    tool: "callgrind",
    functions: functions.slice(0, 100),
    cacheMissRate: refs === 0 ? 0 : misses / refs,
  };
}

const RAW_FN = /^fn=\((\d+)\)\s*(.*)$/;
const PLAIN_FN = /^fn=(.*)$/;
const RAW_FL = /^fl=\((\d+)\)\s*(.*)$/;
const PLAIN_FL = /^fl=(.*)$/;
const CALLEE = /^(?:cfl|cfn|calls)=/;
const RAW_COST = /^\d+\s+(\d+)(?:\s+(\d+))?\s*$/;

/** Time units seen in raw cachegrind headers. */
export type CachegrindTimeUnit = "10ns" | "us" | "ms";

/** Number of a unit's ticks in one millisecond. */
const TICKS_PER_MS: Record<CachegrindTimeUnit, number> = {
  "10ns": 100_000,
  us: 1_000,
  ms: 1,
};

/**
 * Detect the time unit from a raw cachegrind `events:` header.
 *
 * Xdebug 3 writes `Time_(10ns)`, older Xdebug writes microseconds and
 * ruby-prof writes `wall_time` (microseconds). When the header has no explicit
 * unit we fall back to the caller-provided hint.
 */
function detectCachegrindTimeUnit(
  content: string,
): CachegrindTimeUnit | undefined {
  for (const rawLine of content.split("\n")) {
    const match = /^events:\s*(.+)$/i.exec(rawLine.trim());
    if (match === null) {
      continue;
    }
    const header = (match[1] ?? "").toLowerCase();
    if (/10\s*ns/.test(header)) {
      return "10ns";
    }
    if (/(µs|\bus\b|microsecond)/.test(header)) {
      return "us";
    }
    if (/\bwall_time\b/.test(header)) {
      return "us";
    }
    if (/\bms\b|millisecond/.test(header)) {
      return "ms";
    }
    if (/\btime\b/.test(header)) {
      return "us";
    }
    return undefined;
  }
  return undefined;
}

/**
 * Parse a raw cachegrind file such as Xdebug's cachegrind.out.<pid>.
 *
 * The time unit is read from the `events:` header so Xdebug's 10ns ticks and
 * ruby-prof's microsecond wall_time are both converted to milliseconds
 * correctly; self time per function is summed from its cost lines.
 */
export function parseCachegrindFile(
  content: string,
  options: { timeUnit?: CachegrindTimeUnit } = {},
): CallProfile {
  const timeUnit: CachegrindTimeUnit =
    detectCachegrindTimeUnit(content) ?? options.timeUnit ?? "us";
  const ticksPerMs = TICKS_PER_MS[timeUnit];
  const names = new Map<number, string>();
  const files = new Map<number, string>();
  const self = new Map<string, { time: number; calls: number }>();
  let currentFile: string | undefined;
  let currentFn: string | undefined;
  let inCallee = false;

  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (CALLEE.test(line)) {
      inCallee = true;
      continue;
    }
    const fn = RAW_FN.exec(line);
    if (fn !== null) {
      const id = Number.parseInt(fn[1] ?? "0", 10);
      const label = (fn[2] ?? "").trim();
      const name = label === "" ? names.get(id) : label;
      if (name !== undefined) {
        names.set(id, name);
      }
      currentFn = name === undefined ? `fn_${id}` : name;
      inCallee = false;
      continue;
    }
    const plainFn = PLAIN_FN.exec(line);
    if (plainFn !== null) {
      const label = (plainFn[1] ?? "").trim();
      if (label !== "") {
        currentFn = label;
      }
      inCallee = false;
      continue;
    }
    const fl = RAW_FL.exec(line);
    if (fl !== null) {
      const id = Number.parseInt(fl[1] ?? "0", 10);
      const label = (fl[2] ?? "").trim();
      const file = label === "" ? files.get(id) : label;
      if (file !== undefined) {
        files.set(id, file);
      }
      currentFile = file;
      continue;
    }
    const plainFl = PLAIN_FL.exec(line);
    if (plainFl !== null) {
      const label = (plainFl[1] ?? "").trim();
      currentFile = label === "" ? undefined : label;
      continue;
    }
    const cost = RAW_COST.exec(line);
    if (cost !== null && currentFn !== undefined) {
      if (inCallee) {
        continue;
      }
      const value = Number.parseInt(cost[1] ?? "0", 10);
      const location =
        currentFile === undefined ? currentFn : `${currentFn} (${currentFile})`;
      const entry = self.get(location) ?? { time: 0, calls: 0 };
      entry.time += Number.isNaN(value) ? 0 : value;
      entry.calls += 1;
      self.set(location, entry);
    }
  }

  const functions: CallProfile["functions"] = [...self.entries()]
    .map(([location, entry]) => ({
      function: location,
      inclusiveMs: 0,
      selfMs: entry.time / ticksPerMs,
      calls: entry.calls,
    }))
    .sort((a, b) => b.selfMs - a.selfMs)
    .slice(0, 100);

  if (functions.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse cachegrind file: no cost lines found",
      ["Check that the profiler wrote a complete cachegrind.out file."],
    );
  }
  return { tool: "callgrind", functions };
}
