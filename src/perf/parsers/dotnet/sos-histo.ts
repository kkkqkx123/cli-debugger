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

const ROW = /^\s*([0-9a-fA-F]+)\s+([\d,]+)\s+([\d,]+)\s+(.+?)\s*$/;
const TOTAL = /^Total\s+([\d,]+)\s+objects?,\s*([\d,]+)\s+bytes/i;

function parseNumber(value: string | undefined): number {
  return Number.parseInt((value ?? "0").replaceAll(",", ""), 10);
}

/** Parse SOS dumpheap -stat text into a HistogramResult */
export function parseSosHistogram(output: string): HistogramResult {
  const rows: HistogramRow[] = [];
  let reportedInstances: number | undefined;
  let reportedBytes: number | undefined;
  let freeInstances = 0;
  let freeBytes = 0;
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") {
      continue;
    }
    const total = TOTAL.exec(trimmed);
    if (total !== null) {
      reportedInstances = parseNumber(total[1]);
      reportedBytes = parseNumber(total[2]);
      continue;
    }
    if (/^MT\s+Count\s+TotalSize/i.test(trimmed)) {
      continue;
    }
    const match = ROW.exec(line);
    if (match === null) {
      continue;
    }
    const className = (match[4] ?? "").trim();
    const instances = parseNumber(match[2]);
    const bytes = parseNumber(match[3]);
    if (className === "") {
      continue;
    }
    if (/^Free$/i.test(className)) {
      freeInstances += instances;
      freeBytes += bytes;
      continue;
    }
    rows.push({ className, instances, bytes });
  }

  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse SOS dumpheap output",
      [
        'Run `dotnet-dump analyze <file> -c "dumpheap -stat" -c exit`.',
        "Check that the dump matches the installed SDK version.",
      ],
    );
  }

  rows.sort((a, b) => b.bytes - a.bytes);
  const totalBytes =
    reportedBytes === undefined
      ? rows.reduce((sum, row) => sum + row.bytes, 0)
      : Math.max(0, reportedBytes - freeBytes);
  const totalInstances =
    reportedInstances === undefined
      ? rows.reduce((sum, row) => sum + row.instances, 0)
      : Math.max(0, reportedInstances - freeInstances);
  return {
    rows: rows.slice(0, 200),
    totalBytes,
    totalInstances,
    timestamp: new Date(),
  };
}
