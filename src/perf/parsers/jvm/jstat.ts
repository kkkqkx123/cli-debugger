/**
 * jstat -gc output parser
 *
 * Handles `jstat -gc [-t] <pid> [<interval> [<count>]]` output. Column order
 * follows the HotSpot implementation: S0C S1C S0U S1U EC EU OC OU MC MU
 * CCSC CCSU YGC YGCT FGC FGCT CGC CGCT GCT, with an optional Timestamp lead
 * column when -t is supplied.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { GcSample, GcStats } from "../../types/index.js";

const EXPECTED_COLUMNS = [
  "S0C",
  "S1C",
  "S0U",
  "S1U",
  "EC",
  "EU",
  "OC",
  "OU",
  "MC",
  "MU",
  "CCSC",
  "CCSU",
  "YGC",
  "YGCT",
  "FGC",
  "FGCT",
  "CGC",
  "CGCT",
  "GCT",
] as const;

function toNumber(raw: string | undefined, field: string): number {
  if (raw === undefined || raw === "" || raw === "-") {
    return 0;
  }
  const value = Number(raw);
  if (Number.isNaN(value)) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Failed to parse jstat output: invalid number '${raw}' in column ${field}`,
      ["Check that jstat completed successfully for a running JVM."],
    );
  }
  return value;
}

function normalizeHeader(header: string[]): {
  columns: string[];
  hasTimestamp: boolean;
} {
  const upper = header.map((column) => column.toUpperCase());
  if (upper[0] === "TIMESTAMP") {
    return { columns: upper.slice(1), hasTimestamp: true };
  }
  return { columns: upper, hasTimestamp: false };
}

/** Parse one or more jstat -gc data rows */
export function parseJstatGc(output: string): GcSample[] {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length < 2) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse jstat output: missing header or data rows",
      ["Check that jstat completed successfully for a running JVM."],
    );
  }
  const headerLine = lines[0];
  if (headerLine === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse jstat output: missing header",
      ["Check that jstat completed successfully for a running JVM."],
    );
  }
  const header = headerLine.split(/\s+/);
  const { columns, hasTimestamp } = normalizeHeader(header);
  const samples: GcSample[] = [];

  for (const line of lines.slice(1)) {
    const cells = line.split(/\s+/);
    const offset = hasTimestamp ? 1 : 0;
    if (cells.length < columns.length + offset) {
      continue;
    }
    const byName = new Map<string, string>();
    columns.forEach((column, index) => {
      const cell = cells[index + offset];
      if (cell !== undefined) {
        byName.set(column, cell);
      }
    });
    const uptimeRaw = hasTimestamp ? cells[0] : undefined;
    const uptimeSecs = uptimeRaw === undefined ? undefined : Number(uptimeRaw);
    samples.push({
      timestamp: new Date(),
      s0c: toNumber(byName.get("S0C"), "S0C"),
      s1c: toNumber(byName.get("S1C"), "S1C"),
      s0u: toNumber(byName.get("S0U"), "S0U"),
      s1u: toNumber(byName.get("S1U"), "S1U"),
      ec: toNumber(byName.get("EC"), "EC"),
      eu: toNumber(byName.get("EU"), "EU"),
      oc: toNumber(byName.get("OC"), "OC"),
      ou: toNumber(byName.get("OU"), "OU"),
      ygc: Math.trunc(toNumber(byName.get("YGC"), "YGC")),
      ygct: toNumber(byName.get("YGCT"), "YGCT"),
      fgc: Math.trunc(toNumber(byName.get("FGC"), "FGC")),
      fgct: toNumber(byName.get("FGCT"), "FGCT"),
      cgc: Math.trunc(toNumber(byName.get("CGC"), "CGC")),
      cgct: toNumber(byName.get("CGCT"), "CGCT"),
      gct: toNumber(byName.get("GCT"), "GCT"),
      ...(uptimeSecs !== undefined && !Number.isNaN(uptimeSecs)
        ? { uptimeSecs }
        : {}),
    });
  }

  if (samples.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse jstat output: no data rows found",
      ["Check that jstat completed successfully for a running JVM."],
    );
  }
  return samples;
}

/** Aggregate samples into GC statistics */
export function summarizeGcSamples(samples: GcSample[]): GcStats {
  if (samples.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Cannot summarize an empty GC sample list",
      ["Collect at least one jstat sample first."],
    );
  }
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (first === undefined || last === undefined) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Cannot summarize an empty GC sample list",
      ["Collect at least one jstat sample first."],
    );
  }
  const minorCount = Math.max(0, last.ygc - first.ygc);
  const minorTimeSecs = Math.max(0, last.ygct - first.ygct);
  const majorCount = Math.max(0, last.fgc - first.fgc);
  const majorTimeSecs = Math.max(0, last.fgct - first.fgct);
  const totalGcCount = minorCount + majorCount;
  const totalGcTimeMs = (minorTimeSecs + majorTimeSecs) * 1000;
  return {
    samples,
    avgMinorGcMs: minorCount === 0 ? 0 : (minorTimeSecs * 1000) / minorCount,
    avgMajorGcMs: majorCount === 0 ? 0 : (majorTimeSecs * 1000) / majorCount,
    totalGcCount,
    totalGcTimeMs,
  };
}

/** Expected jstat -gc column names for capability checks */
export function expectedJstatColumns(): readonly string[] {
  return EXPECTED_COLUMNS;
}
