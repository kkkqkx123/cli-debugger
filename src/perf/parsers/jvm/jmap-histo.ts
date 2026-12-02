/**
 * jmap -histo / jcmd GC.class_histogram output parser
 *
 * Supports JDK 8 (no module suffix) and JDK 9+ (`class name (module)`)
 * variants, with or without the trailing Total line.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { HistogramResult, HistogramRow } from "../../types/index.js";

/** Options for histogram parsing */
export interface ParseHistoOptions {
  /** Keep only the first N rows */
  top?: number;
  /** Timestamp override (defaults to now) */
  timestamp?: Date;
}

const ROW_PATTERN = /^\s*(\d+):\s+(\d+)\s+(\d+)\s+(.+?)\s*$/;

function parseRow(line: string): HistogramRow | null {
  const match = ROW_PATTERN.exec(line.trim());
  if (match === null) {
    return null;
  }
  const className = (match[4] ?? "").trim();
  const instances = Number.parseInt(match[2] ?? "", 10);
  const bytes = Number.parseInt(match[3] ?? "", 10);
  if (className === "" || Number.isNaN(instances) || Number.isNaN(bytes)) {
    return null;
  }
  return { className, instances, bytes };
}

/**
 * Parse histogram text into a HistogramResult.
 * Header lines, Total lines and rank prefixes are handled.
 */
export function parseHisto(
  output: string,
  options: ParseHistoOptions = {},
): HistogramResult {
  const rows: HistogramRow[] = [];
  let totalBytes = 0;
  let totalInstances = 0;
  let explicitTotal = false;

  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    if (
      line.startsWith("num ") ||
      line.startsWith("---") ||
      line.startsWith("Total ")
    ) {
      const totalMatch = /^Total\s+(\d+)\s+(\d+)\s*$/.exec(line);
      if (totalMatch !== null) {
        totalInstances = Number.parseInt(totalMatch[1] ?? "", 10);
        totalBytes = Number.parseInt(totalMatch[2] ?? "", 10);
        if (!Number.isNaN(totalInstances) && !Number.isNaN(totalBytes)) {
          explicitTotal = true;
        }
      }
      continue;
    }
    // Skip the `<pid>:` prefix line emitted by jcmd (e.g. `1234:`)
    if (/^\d+:$/.test(line)) {
      continue;
    }
    const row = parseRow(line);
    if (row !== null) {
      rows.push(row);
    }
  }

  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse heap histogram: no class rows found",
      [
        "Check that the target is a running JVM and the JDK tools match its version.",
        "For JDK 9+, jcmd GC.class_histogram produces the same format.",
      ],
    );
  }

  const limited =
    options.top !== undefined && options.top >= 0
      ? rows.slice(0, options.top)
      : rows;
  if (!explicitTotal) {
    totalBytes = rows.reduce((sum, row) => sum + row.bytes, 0);
    totalInstances = rows.reduce((sum, row) => sum + row.instances, 0);
  }

  return {
    rows: limited,
    totalBytes,
    totalInstances,
    timestamp: options.timestamp ?? new Date(),
  };
}
