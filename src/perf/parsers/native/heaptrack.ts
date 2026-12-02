/**
 * heaptrack_print summary parser
 *
 * Parses lines such as:
 * `peak heap memory consumption: 12.34M`
 * `total memory leaked: 1.2K`
 * plus the top allocation table into a MemoryProfile.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { MemoryProfile } from "../../types/index.js";

const PEAK_LINE = /peak heap memory consumption:\s*([\d.]+)([KMG]?)/i;
const ALLOC_ROW =
  /^\s*([\d.]+[KMG]?)\s+(?:in\s+(\d+)\s+allocations?)?\s*(.+?)\s*$/i;

function toBytes(raw: string, unit: string): number {
  const value = Number.parseFloat(raw);
  if (Number.isNaN(value)) {
    return 0;
  }
  const upper = unit.toUpperCase();
  if (upper === "K") {
    return value * 1024;
  }
  if (upper === "M") {
    return value * 1024 * 1024;
  }
  if (upper === "G") {
    return value * 1024 * 1024 * 1024;
  }
  return value;
}

/** Parse heaptrack_print text into a MemoryProfile */
export function parseHeaptrack(output: string): MemoryProfile {
  let peakBytes = 0;
  const topAllocs: MemoryProfile["topAllocs"] = [];

  for (const line of output.split("\n")) {
    const peak = PEAK_LINE.exec(line);
    if (peak !== null) {
      peakBytes = toBytes(peak[1] ?? "0", peak[2] ?? "");
      continue;
    }
    const row = ALLOC_ROW.exec(line.trim());
    if (row !== null && /at\s|in\s/.test(line)) {
      const bytes = toBytes(row[1] ?? "0", "");
      const count = Number.parseInt(row[2] ?? "1", 10);
      const location = (row[3] ?? "").trim();
      if (location !== "" && bytes > 0) {
        topAllocs.push({
          location,
          sizeBytes: bytes,
          count: Number.isNaN(count) ? 1 : count,
        });
      }
    }
  }

  if (peakBytes === 0 && topAllocs.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse heaptrack output: no peak or allocations found",
      ["Run heaptrack_print on a valid heaptrack data file."],
    );
  }

  topAllocs.sort((a, b) => b.sizeBytes - a.sizeBytes);
  return {
    tool: "heaptrack",
    peakBytes,
    topAllocs: topAllocs.slice(0, 20),
    timeline: peakBytes > 0 ? [{ t: 0, heapBytes: peakBytes }] : [],
  };
}
