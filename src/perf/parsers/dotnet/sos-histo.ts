/**
 * SOS dumpheap -stat parser
 *
 * Parses the object histogram emitted by dotnet-dump / SOS:
 *   MT    Count    TotalSize Class Name
 *   ...
 *   Total N objects, M bytes
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { HistogramResult, HistogramRow } from "../../types/index.js";

const ROW = /^\s*([0-9a-fA-F]+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/;

/** Parse SOS dumpheap -stat text into a HistogramResult */
export function parseSosHistogram(output: string): HistogramResult {
  const rows: HistogramRow[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (
      trimmed === "" ||
      /^MT\s+Count\s+TotalSize/i.test(trimmed) ||
      /^Total\s+\d+/i.test(trimmed)
    ) {
      continue;
    }
    const match = ROW.exec(line);
    if (match === null) {
      continue;
    }
    const className = (match[4] ?? "").trim();
    if (className === "" || /^Free$/i.test(className)) {
      continue;
    }
    const instances = Number.parseInt(match[2] ?? "0", 10);
    const bytes = Number.parseInt(match[3] ?? "0", 10);
    if (Number.isNaN(instances) || Number.isNaN(bytes)) {
      continue;
    }
    rows.push({ className, instances, bytes });
  }

  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse SOS dumpheap output",
      [
        "Run `dotnet-dump analyze <file> -c \"dumpheap -stat\" -c exit`.",
        "Check that the dump matches the installed SDK version.",
      ],
    );
  }

  rows.sort((a, b) => b.bytes - a.bytes);
  return {
    rows: rows.slice(0, 200),
    totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    totalInstances: rows.reduce((sum, row) => sum + row.instances, 0),
    timestamp: new Date(),
  };
}
