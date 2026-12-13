/**
 * tracemalloc snapshot parser
 *
 * The python.tracemalloc wrapper emits a JSON object with
 * totalSizeBytes / peakBytes / topAllocs on stderr. Parsing stays strict
 * about missing fields so version drift surfaces as output_parse_error
 * instead of silent zeros.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { MemoryTrace } from "../../types/index.js";

interface SnapshotDocument {
  totalSizeBytes?: unknown;
  peakBytes?: unknown;
  topAllocs?: unknown;
}

/** Extract the last JSON object line from tracemalloc stderr output */
export function extractTracemallocJson(stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter((line) => line.trim().startsWith("{"));
  const last = lines[lines.length - 1]?.trim();
  if (last === undefined || last === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "tracemalloc wrapper produced no snapshot JSON",
      ["Check that the target script ran under `python -X tracemalloc`."],
    );
  }
  return last;
}

/** Parse the tracemalloc wrapper snapshot JSON into a MemoryTrace */
export function parseTracemallocSnapshot(stderr: string): MemoryTrace {
  const json = extractTracemallocJson(stderr);
  let document: SnapshotDocument;
  try {
    document = JSON.parse(json) as SnapshotDocument;
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse tracemalloc snapshot JSON",
      ["The wrapper output may be truncated; re-run the command."],
      { cause: error },
    );
  }
  const totalSizeBytes = Number(document.totalSizeBytes);
  const peakBytes = Number(document.peakBytes);
  if (!Number.isFinite(totalSizeBytes) || !Number.isFinite(peakBytes)) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "tracemalloc snapshot is missing totalSizeBytes or peakBytes",
      ["Re-run the command; the wrapper output may be truncated."],
    );
  }
  const topAllocs: MemoryTrace["topAllocs"] = [];
  if (Array.isArray(document.topAllocs)) {
    for (const raw of document.topAllocs) {
      if (typeof raw !== "object" || raw === null) {
        continue;
      }
      const record = raw as Record<string, unknown>;
      const location = record["location"];
      const sizeBytes = Number(record["sizeBytes"]);
      const count = Number(record["count"]);
      if (typeof location === "string" && Number.isFinite(sizeBytes)) {
        topAllocs.push({ location, sizeBytes, count: Number.isFinite(count) ? count : 0 });
      }
    }
  }
  if (topAllocs.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "tracemalloc snapshot contained no allocation sites",
      [
        "The script may have finished too quickly to allocate tracked memory.",
        "Ensure the snapshot was taken while allocations were live.",
      ],
    );
  }
  return {
    topAllocs: topAllocs.slice(0, 25),
    totalSizeBytes,
    peakBytes,
  };
}
