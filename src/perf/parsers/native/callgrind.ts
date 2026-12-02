/**
 * valgrind callgrind_annotate output parser
 *
 * Parses the function table produced by:
 * `callgrind_annotate --auto=yes callgrind.out.<pid>`
 * into a CallProfile with inclusive/self costs.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CallProfile } from "../../types/index.js";

const TWO_PCT =
  /^\s*([\d.,]+)\s+\(([\d.]+)%\)\s+[\d.,]+\s+\(([\d.]+)%\)(?:\s+[\d.,]+)*\s+([\d.,]+)\s+(.+?)\s*$/;
const ONE_PCT =
  /^\s*([\d.,]+)\s+\(([\d.]+)%\)\s+(?:[\d.,]+\s+){0,8}([\d.,]+)\s+([^\d\s].*?)\s*$/;

function parseCount(raw: string): number {
  const value = Number.parseInt(raw.replace(/,/g, ""), 10);
  return Number.isNaN(value) ? 0 : value;
}

/** Parse callgrind_annotate text into a CallProfile */
export function parseCallgrind(
  output: string,
  options: { tool?: CallProfile["tool"] } = {},
): CallProfile {
  const functions: CallProfile["functions"] = [];

  for (const line of output.split("\n")) {
    if (!line.includes("(") || !line.includes("%")) {
      continue;
    }
    const two = TWO_PCT.exec(line);
    if (two !== null) {
      const fn = (two[5] ?? "").trim();
      if (fn !== "" && !fn.startsWith("-")) {
        functions.push({
          function: fn,
          inclusiveMs: parseCount(two[1] ?? "0"),
          selfMs: parseCount(two[3] ?? "0"),
          calls: parseCount(two[4] ?? "0"),
        });
      }
      continue;
    }
    const one = ONE_PCT.exec(line);
    if (one === null) {
      continue;
    }
    const fn = (one[4] ?? "").trim();
    if (fn === "" || fn.startsWith("-")) {
      continue;
    }
    functions.push({
      function: fn,
      inclusiveMs: parseCount(one[1] ?? "0"),
      selfMs: 0,
      calls: parseCount(one[3] ?? "0"),
    });
  }

  if (functions.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse callgrind output: no functions found",
      ["Run callgrind_annotate on a valid callgrind.out file."],
    );
  }

  functions.sort((a, b) => b.selfMs - a.selfMs);
  return { tool: options.tool ?? "callgrind", functions: functions.slice(0, 100) };
}
