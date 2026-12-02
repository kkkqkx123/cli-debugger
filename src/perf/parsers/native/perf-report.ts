/**
 * perf report --stdio output parser
 *
 * Handles the children/self table plus `--folded`-style folded stack lines
 * (`a;b;c 12`). Both forms converge on hotSpots and foldedStacks.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CpuProfile } from "../../types/index.js";

const REPORT_ROW =
  /^\s*([\d.]+)%\s+([\d.]+)%\s+\S+\s+\S+\s+\[[a-z.]\]\s+(.+?)\s*$/;
const FOLDED_LINE = /^(\S(?:.*\S)?)\s+(\d+)\s*$/;

function foldedFromHotSpots(
  hotSpots: Array<{ symbol: string; percentage: number }>,
  sampleCount: number,
): string[] {
  return hotSpots.map((entry) => {
    const samples = Math.max(1, Math.round((entry.percentage / 100) * sampleCount));
    return `${entry.symbol} ${samples}`;
  });
}

/** Parse `perf report --stdio` text into a CpuProfile */
export function parsePerfReport(
  output: string,
  options: { durationMs?: number } = {},
): CpuProfile {
  const hotSpots: Array<{ symbol: string; percentage: number }> = [];
  const foldedStacks: string[] = [];
  let sampleCount = 0;

  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const folded = FOLDED_LINE.exec(trimmed);
    if (folded !== null && folded[1]?.includes(";")) {
      const samples = Number.parseInt(folded[2] ?? "0", 10);
      if (!Number.isNaN(samples) && samples > 0) {
        foldedStacks.push(trimmed);
        sampleCount += samples;
      }
      continue;
    }
    const row = REPORT_ROW.exec(line);
    if (row !== null) {
      const percentage = Number.parseFloat(row[1] ?? "");
      const symbol = (row[3] ?? "").trim();
      if (!Number.isNaN(percentage) && symbol !== "") {
        hotSpots.push({ symbol, percentage });
      }
    }
  }

  hotSpots.sort((a, b) => b.percentage - a.percentage);

  if (hotSpots.length === 0 && foldedStacks.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse perf report output: no samples found",
      ["Verify perf record collected samples with symbols enabled."],
    );
  }

  const total = sampleCount > 0 ? sampleCount : 1000;
  const folded =
    foldedStacks.length > 0 ? foldedStacks : foldedFromHotSpots(hotSpots, total);

  return {
    tool: "perf",
    durationMs: options.durationMs ?? 0,
    sampleCount: total,
    foldedStacks: folded,
    hotSpots: hotSpots.slice(0, 50).map((entry) => ({
      symbol: entry.symbol,
      percentage: entry.percentage,
    })),
  };
}

/** Parse folded-stack text (`stack;frames samples`) directly */
export function parseFoldedStacks(
  output: string,
  options: { durationMs?: number; tool?: CpuProfile["tool"] } = {},
): CpuProfile {
  const foldedStacks: string[] = [];
  let sampleCount = 0;
  const counts = new Map<string, number>();

  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") {
      continue;
    }
    const match = FOLDED_LINE.exec(trimmed);
    if (match === null) {
      continue;
    }
    const samples = Number.parseInt(match[2] ?? "0", 10);
    if (Number.isNaN(samples) || samples <= 0) {
      continue;
    }
    foldedStacks.push(trimmed);
    sampleCount += samples;
    const top = (match[1] ?? "").split(";").pop() ?? "";
    counts.set(top, (counts.get(top) ?? 0) + samples);
  }

  if (foldedStacks.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse folded stacks: no stack lines found",
      ["Verify the folded input uses 'a;b;c samples' format."],
    );
  }

  const hotSpots = [...counts.entries()]
    .map(([symbol, samples]) => ({
      symbol,
      percentage: sampleCount === 0 ? 0 : (samples / sampleCount) * 100,
    }))
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 50);

  return {
    tool: options.tool ?? "perf",
    durationMs: options.durationMs ?? 0,
    sampleCount,
    foldedStacks,
    hotSpots,
  };
}
