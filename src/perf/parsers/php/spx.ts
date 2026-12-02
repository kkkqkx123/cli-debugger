/**
 * php-spx report parser
 *
 * Accepts the JSON report enabled with SPX_REPORT (or an exported JSON
 * document) and produces CPU and memory views from the same function list.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CpuHotSpot, CpuProfile, MemoryProfile } from "../../types/index.js";

interface SpxFunction {
  name?: string;
  wall_time?: number;
  memory?: number;
  calls?: number;
}

interface SpxDocument {
  functions?: SpxFunction[];
  total_wall_time?: number;
  total_memory?: number;
}

/** Combined php-spx views */
export interface SpxResult {
  cpu: CpuProfile;
  memory: MemoryProfile;
}

/** Parse a php-spx JSON report */
export function parseSpx(input: string | SpxDocument): SpxResult {
  let document: SpxDocument;
  if (typeof input === "string") {
    try {
      document = JSON.parse(input) as SpxDocument;
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "Failed to parse php-spx report",
        [
          "Export the SPX report as JSON.",
          "Set SPX_REPORT=full and SPX_DATA_DIR to a writable directory.",
        ],
        { cause: error },
      );
    }
  } else {
    document = input;
  }

  const functions = document.functions ?? [];
  if (functions.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "php-spx report contains no functions",
      ["Check that the wrapped script executed and allocated memory."],
    );
  }

  const totalWall =
    document.total_wall_time ??
    functions.reduce((sum, entry) => sum + (entry.wall_time ?? 0), 0);
  const totalMemory =
    document.total_memory ??
    functions.reduce((sum, entry) => sum + (entry.memory ?? 0), 0);

  const hotSpots: CpuHotSpot[] = functions
    .map((entry) => ({
      symbol: entry.name ?? "unknown",
      percentage:
        totalWall === 0 ? 0 : ((entry.wall_time ?? 0) / totalWall) * 100,
    }))
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 50);

  const topAllocs = functions
    .map((entry) => ({
      location: entry.name ?? "unknown",
      sizeBytes: entry.memory ?? 0,
      count: entry.calls ?? 0,
    }))
    .sort((a, b) => b.sizeBytes - a.sizeBytes)
    .slice(0, 50);

  return {
    cpu: {
      tool: "php-spx",
      durationMs: totalWall,
      sampleCount: functions.length,
      foldedStacks: hotSpots.map(
        (entry) => `${entry.symbol} ${Math.max(1, Math.round(entry.percentage))}`,
      ),
      hotSpots,
    },
    memory: {
      tool: "php-spx",
      peakBytes: totalMemory,
      topAllocs,
      timeline: [],
    },
  };
}
