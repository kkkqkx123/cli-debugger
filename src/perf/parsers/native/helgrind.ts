/**
 * valgrind helgrind / drd output parser
 *
 * Extracts data races, lock order violations and deadlocks from
 * `valgrind --tool=helgrind|drd` stderr text into a LockProfile.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { LockProfile } from "../../types/index.js";

const RACE_HEADER = /Possible data race/i;
const PID_PREFIX = /^==\d+==\s*/;
const LOCK_ORDER = /lock order|thread.*acquired.*lock/i;
const DEADLOCK = /deadlock|lock cycle/i;
const LOCATION = /(?:at|by)\s+(0x[0-9A-Fa-f]+:?\s*)?(.+?)(?:\s+\((.+?)\))?\s*$/;

/** Parse helgrind/drd stderr text into a LockProfile */
export function parseHelgrind(
  output: string,
  options: { tool?: "helgrind" | "drd"; durationMs?: number } = {},
): LockProfile {
  const tool = options.tool ?? "helgrind";
  const races: Array<{ location: string; kind: string }> = [];
  const contentions: LockProfile["contentions"] = [];
  const deadlocks: string[][] = [];

  const lines = output.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (RACE_HEADER.test(line)) {
      const next = lines
        .slice(index + 1, index + 6)
        .map((entry) => entry.replace(PID_PREFIX, "").trim())
        .filter((entry) => entry.startsWith("at ") || entry.startsWith("by "));
      const location =
        next.length > 0 ? (next[0]?.replace(/^(at|by)\s+/, "") ?? "unknown") : "unknown";
      races.push({ location, kind: "data-race" });
      continue;
    }
    if (LOCK_ORDER.test(line)) {
      const match = LOCATION.exec(line.trim());
      const lock = match?.[2]?.trim() || line.trim().slice(0, 120);
      contentions.push({ lock, waiters: 1, totalWaitMs: 0 });
      continue;
    }
    if (DEADLOCK.test(line)) {
      deadlocks.push([line.trim().slice(0, 200)]);
    }
  }

  if (races.length === 0 && contentions.length === 0 && deadlocks.length === 0) {
    if (/ERROR SUMMARY: 0 errors/.test(output)) {
      return {
        tool,
        durationMs: options.durationMs ?? 0,
        contentions: [],
        deadlocks: [],
        races: [],
      };
    }
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse helgrind output: no races or lock issues found",
      ["Verify the program ran under --tool=helgrind or --tool=drd."],
    );
  }

  return {
    tool,
    durationMs: options.durationMs ?? 0,
    contentions,
    deadlocks,
    races,
  };
}
