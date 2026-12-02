/**
 * cProfile / pstats output parser
 *
 * Handles the human-readable table printed by `pstats.Stats.print_stats()`
 * (also produced by `python -m cProfile -s tottime script.py`). Columns are
 * `ncalls  tottime  percall  cumtime  percall  filename:lineno(function)`.
 * Both whitespace-separated and fixed-width variants are accepted.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { PythonProfile } from "../../types/index.js";

const ROW_PATTERN =
  /^\s*(\S+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+(.+?)\s*$/;

interface PstatsRow {
  function: string;
  totalMs: number;
}

function parsePstatsRow(line: string): PstatsRow | null {
  const match = ROW_PATTERN.exec(line);
  if (match === null) {
    return null;
  }
  const location = (match[6] ?? "").trim();
  if (
    location === "" ||
    location.includes("ncalls") ||
    location.startsWith("filename") ||
    location.startsWith("Ordered by")
  ) {
    return null;
  }
  const cumtime = Number.parseFloat(match[4] ?? "");
  if (Number.isNaN(cumtime)) {
    return null;
  }
  return { function: location, totalMs: cumtime * 1000 };
}

/** Parse pstats text into a PythonProfile */
export function parsePstats(
  output: string,
  options: { top?: number; durationMs?: number } = {},
): PythonProfile {
  const rows: PstatsRow[] = [];
  for (const line of output.split("\n")) {
    const row = parsePstatsRow(line);
    if (row !== null) {
      rows.push(row);
    }
  }
  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse pstats output: no function rows found",
      [
        "Run the program with python -m cProfile -s cumtime first.",
        "Check that the profile output was captured completely.",
      ],
    );
  }
  const sorted = [...rows].sort((a, b) => b.totalMs - a.totalMs);
  const limited =
    options.top !== undefined && options.top >= 0
      ? sorted.slice(0, options.top)
      : sorted;
  const total = sorted.reduce((sum, row) => sum + row.totalMs, 0);
  return {
    tool: "cProfile",
    durationMs: options.durationMs ?? 0,
    hotSpots: limited.map((row) => ({
      function: row.function,
      totalMs: row.totalMs,
      percentage: total === 0 ? 0 : (row.totalMs / total) * 100,
    })),
    foldedStacks: limited.map(
      (row) => `${row.function} ${row.totalMs.toFixed(1)}`,
    ),
  };
}
