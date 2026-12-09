/**
 * go tool pprof -top output parser
 *
 * Handles the tabular text produced by `go tool pprof -top
 * -nodecount=N <profile>`. The header carries the sample totals and the
 * duration, each body row carries flat / cum timings for one symbol.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { GoHotSpot, GoProfile } from "../../types/index.js";

const HEADER_PATTERN =
  /Showing nodes accounting for\s+(.+?),\s+([\d.]+)%\s+of\s+(.+?)\s+total/i;
const DURATION_PATTERN = /Duration:\s*([\d.]+s)/i;
const ROW_PATTERN =
  /^\s*(\S+)\s+([\d.]+)%\s+([\d.]+)%\s+(\S+)\s+([\d.]+)%\s+(.+?)\s*$/;

/** Whether a pprof total like `0`, `0kB` or `0s` carries zero samples */
function isZeroTotal(total: string): boolean {
  if (total.trim() === "") {
    return false;
  }
  const value = Number.parseFloat(total);
  return !Number.isNaN(value) && value === 0;
}

function parseDurationMs(header: string): number {
  const match = DURATION_PATTERN.exec(header);
  if (match?.[1] === undefined) {
    return 0;
  }
  const raw = match[1].trim().toLowerCase();
  if (raw.endsWith("ms")) {
    return Number.parseFloat(raw.slice(0, -2));
  }
  if (raw.endsWith("s")) {
    return Number.parseFloat(raw.slice(0, -1)) * 1000;
  }
  const value = Number.parseFloat(raw);
  return Number.isNaN(value) ? 0 : value;
}

function parseRow(line: string): GoHotSpot | null {
  const match = ROW_PATTERN.exec(line);
  if (match === null) {
    return null;
  }
  const flat = match[1] ?? "";
  const flatPercent = Number.parseFloat(match[2] ?? "");
  const sumPercent = Number.parseFloat(match[3] ?? "");
  const cum = match[4] ?? "";
  const cumPercent = Number.parseFloat(match[5] ?? "");
  const fn = (match[6] ?? "").trim();
  if (
    flat === "" ||
    fn === "" ||
    Number.isNaN(flatPercent) ||
    Number.isNaN(sumPercent) ||
    Number.isNaN(cumPercent)
  ) {
    return null;
  }
  return {
    flat,
    flatPercent,
    sumPercent,
    cum,
    cumPercent,
    function: fn,
  };
}

/** Parse `go tool pprof -top` text into a GoProfile */
export function parsePprofTop(
  output: string,
  options: {
    kind?: GoProfile["kind"];
    durationMs?: number;
    profileFile?: string;
    top?: number;
  } = {},
): GoProfile {
  const lines = output.split("\n");
  let totalSamples = "";
  let headerDurationMs = 0;
  let emptyTotal = false;
  const hotSpots: GoHotSpot[] = [];

  for (const line of lines) {
    const header = HEADER_PATTERN.exec(line);
    if (header !== null) {
      totalSamples = (header[1] ?? "").trim();
      emptyTotal = emptyTotal || isZeroTotal(totalSamples);
      const fromShowing = parseDurationMs(line);
      if (fromShowing > 0) {
        headerDurationMs = fromShowing;
      }
      continue;
    }
    if (DURATION_PATTERN.test(line) && headerDurationMs === 0) {
      headerDurationMs = parseDurationMs(line);
      continue;
    }
    if (
      line.includes("flat  flat%") ||
      line.includes("Showing nodes") ||
      line.trim() === "" ||
      line.trim().startsWith("File:") ||
      line.trim().startsWith("Build ID:") ||
      line.trim().startsWith("Type:") ||
      line.trim().startsWith("Time:")
    ) {
      continue;
    }
    const row = parseRow(line);
    if (row !== null) {
      hotSpots.push(row);
    }
  }

  if (hotSpots.length === 0) {
    if (emptyTotal) {
      return {
        kind: options.kind ?? "cpu",
        durationMs: options.durationMs ?? headerDurationMs,
        totalSamples: "no output",
        hotSpots: [],
        ...(options.profileFile === undefined
          ? {}
          : { profileFile: options.profileFile }),
        foldedStacks: [],
      };
    }
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse pprof top output: no hotspot rows found",
      [
        "Check that the profile file was fetched successfully.",
        "Run go tool pprof -top manually to inspect the output.",
      ],
    );
  }

  const limited =
    options.top !== undefined && options.top >= 0
      ? hotSpots.slice(0, options.top)
      : hotSpots;
  return {
    kind: options.kind ?? "cpu",
    durationMs: options.durationMs ?? headerDurationMs,
    totalSamples,
    hotSpots: limited,
    ...(options.profileFile === undefined
      ? {}
      : { profileFile: options.profileFile }),
    foldedStacks: toFoldedStacks(limited),
  };
}

/** Convert pprof top rows to folded-stack lines */
export function toFoldedStacks(rows: GoHotSpot[]): string[] {
  return rows.map((row) => `${row.function} ${row.flat}`);
}
