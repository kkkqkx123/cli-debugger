/**
 * DHAT JSON parser
 *
 * DHAT emits a JSON document with program points carrying total bytes
 * (tb) and total allocations (tl). The parser maps these to MemoryProfile
 * top allocation sites.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { MemoryProfile } from "../../types/index.js";

interface DhatFrame {
  fn?: string;
  file?: string;
  line?: number;
}

interface DhatProgramPoint {
  tb?: number;
  tl?: number;
  fs?: DhatFrame[];
}

/** Subset of the DHAT JSON document used here */
export interface DhatDocument {
  pps?: DhatProgramPoint[];
}

function frameLocation(frame: DhatFrame): string {
  const fn = frame.fn?.trim();
  const file = frame.file?.trim();
  const line = frame.line;
  const where =
    file === undefined || file === ""
      ? undefined
      : line === undefined
        ? file
        : `${file}:${line}`;
  if (fn !== undefined && fn !== "") {
    return where === undefined ? fn : `${fn} (${where})`;
  }
  return where ?? "unknown";
}

/** Parse a DHAT JSON document into a MemoryProfile */
export function parseDhat(input: string | DhatDocument): MemoryProfile {
  let document: DhatDocument;
  if (typeof input === "string") {
    try {
      document = JSON.parse(input) as DhatDocument;
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "Failed to parse DHAT JSON",
        ["Re-run with valgrind --tool=dhat and keep the .json output."],
        { cause: error },
      );
    }
  } else {
    document = input;
  }

  const points = document.pps ?? [];
  if (points.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "DHAT profile contains no program points",
      ["Check that the wrapped binary allocated memory during the run."],
    );
  }

  const topAllocs = points
    .map((point) => ({
      location:
        point.fs === undefined || point.fs.length === 0
          ? "unknown"
          : point.fs.map(frameLocation).join(" <- "),
      sizeBytes: point.tb ?? 0,
      count: point.tl ?? 0,
    }))
    .sort((a, b) => b.sizeBytes - a.sizeBytes)
    .slice(0, 100);

  const peakBytes = topAllocs.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  return {
    tool: "dhat",
    peakBytes,
    topAllocs,
    timeline: [],
  };
}
