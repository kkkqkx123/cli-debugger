/**
 * gprof flat-profile parser
 *
 * `gprof <binary> gmon.out` prints a flat profile table with one row per
 * function: index, % time, self seconds, cumulative, calls, self/call,
 * total/call, name. Aggregates the flat rows into a CallProfile.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CallProfile } from "../../types/index.js";

const NUMERIC_TOKEN = /^[\d.]+(?:e\+\d+)?$/;

/** Parse a gprof flat profile text into a CallProfile */
export function parseGprofFlat(
  content: string,
  options: { file?: string } = {},
): CallProfile {
  const source = options.file ?? "gprof output";
  const trimmed = content.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is empty`,
      ["Run `gprof <binary> gmon.out` against a binary compiled with -pg."],
    );
  }

  const functions: CallProfile["functions"] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    // Flat-profile rows end with `name [index]`; call-graph lines and
    // headers are filtered by the numeric-column shape below.
    if (!line.includes("[") || !line.includes("]")) {
      continue;
    }
    const tokens = line.trim().split(/\s+/);
    if (tokens.length < 5) {
      continue;
    }
    let nameIndex = tokens.length - 1;
    if (/^\[\d+\]$/.test(tokens[nameIndex] ?? "")) {
      nameIndex -= 1;
    }
    const name = tokens[nameIndex];
    if (name === undefined || name === "" || NUMERIC_TOKEN.test(name)) {
      continue;
    }
    const numerics = tokens.slice(0, nameIndex);
    if (numerics.length < 3 || !numerics.every((token) => NUMERIC_TOKEN.test(token))) {
      continue;
    }
    // Column order: % time, cumulative seconds, self seconds, calls,
    // self/call, total/call. Recursive rows show calls like "1.00+1000".
    const selfSecs = Number.parseFloat(numerics[2] ?? "0");
    const cumulativeSecs = Number.parseFloat(numerics[1] ?? "0");
    const callsToken = numerics[3] ?? "";
    const callsValue = Number.parseFloat(callsToken.split("+").pop() ?? "0");
    functions.push({
      function: name,
      inclusiveMs: Number((cumulativeSecs * 1000).toFixed(3)),
      selfMs: Number((selfSecs * 1000).toFixed(3)),
      calls: Number.isFinite(callsValue) && callsValue > 0 ? Math.round(callsValue) : 1,
    });
  }
  if (functions.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No flat-profile rows found in ${source}`,
      [
        "Check that the file is a gprof flat profile (gprof <binary> gmon.out).",
        "Binaries must be compiled with -pg to emit gmon.out data.",
      ],
    );
  }
  functions.sort((a, b) => b.selfMs - a.selfMs);
  return { tool: "gprof", functions: functions.slice(0, 200) };
}
