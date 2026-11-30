/**
 * valgrind cachegrind (cg_annotate) output parser
 *
 * Extracts the I/D/LL miss summary plus per-function costs.
 */

import { PerfError, PerfErrorCode } from "../errors.js";
import type { CallProfile } from "../types.js";

const SUMMARY_LINE = /^([ID]|LL[a-z]*)\s+(refs|misses|miss rate):\s+([\d,]+)/i;
const FN_ROW =
  /^\s*([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+([\d,]+)\s+(.+?)\s*$/;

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

  for (const line of output.split("\n")) {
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
