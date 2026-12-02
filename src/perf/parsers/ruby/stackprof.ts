/**
 * stackprof profile parser
 *
 * Reads the JSON dump written by `stackprof --out` and, as a fallback,
 * the text report. Frame self samples become CPU hotspots.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CpuHotSpot, CpuProfile } from "../../types/index.js";

interface StackprofFrame {
  name?: string;
  file?: string;
  line?: number;
  total?: number;
  self?: number;
  samples?: number;
  total_samples?: number;
}

interface StackprofDocument {
  mode?: string;
  samples?: number;
  frames?: StackprofFrame[] | Record<string, StackprofFrame>;
}

const TEXT_ROW = /^\s*([\d.]+)%\s+(\d+)\s+(?:[\d.]+\s+)?(.+?)\s*$/;

/** Parse a stackprof JSON dump into a CpuProfile */
export function parseStackprof(input: string): CpuProfile {
  let document: StackprofDocument;
  try {
    document = JSON.parse(input) as StackprofDocument;
  } catch {
    return parseStackprofText(input);
  }
  const frames =
    document.frames === undefined
      ? []
      : Array.isArray(document.frames)
        ? document.frames
        : Object.values(document.frames);
  if (frames.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "stackprof profile contains no frames",
      ["Run stackprof with --out and check the dump file."],
    );
  }
  const totalSamples =
    document.samples ??
    frames.reduce(
      (sum, frame) =>
        sum + (frame.total_samples ?? frame.total ?? frame.self ?? 0),
      0,
    );
  const hotSpots: CpuHotSpot[] = frames
    .map((frame) => {
      const self = frame.samples ?? frame.self ?? 0;
      return {
        symbol: frame.name ?? "unknown",
        percentage: totalSamples === 0 ? 0 : (self / totalSamples) * 100,
        selfPercentage: totalSamples === 0 ? 0 : (self / totalSamples) * 100,
      };
    })
    .filter((entry) => entry.percentage > 0)
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 50);

  return {
    tool: "stackprof",
    durationMs: 0,
    sampleCount: totalSamples,
    foldedStacks: hotSpots.map(
      (entry) => `${entry.symbol} ${Math.max(1, Math.round(entry.percentage))}`,
    ),
    hotSpots,
  };
}

function parseStackprofText(output: string): CpuProfile {
  const hotSpots: CpuHotSpot[] = [];
  let sampleCount = 0;
  for (const line of output.split("\n")) {
    const match = TEXT_ROW.exec(line);
    if (match === null) {
      continue;
    }
    const percentage = Number.parseFloat(match[1] ?? "0");
    const samples = Number.parseInt(match[2] ?? "0", 10);
    const symbol = (match[3] ?? "").trim();
    if (symbol === "" || Number.isNaN(percentage)) {
      continue;
    }
    sampleCount += Number.isNaN(samples) ? 0 : samples;
    hotSpots.push({ symbol, percentage });
  }
  if (hotSpots.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse stackprof output",
      ["Run `stackprof --text <dump>` to inspect the report."],
    );
  }
  hotSpots.sort((a, b) => b.percentage - a.percentage);
  return {
    tool: "stackprof",
    durationMs: 0,
    sampleCount,
    foldedStacks: hotSpots.map(
      (entry) => `${entry.symbol} ${Math.max(1, Math.round(entry.percentage))}`,
    ),
    hotSpots: hotSpots.slice(0, 50),
  };
}
