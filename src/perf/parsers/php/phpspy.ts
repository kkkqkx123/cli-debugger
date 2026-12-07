/**
 * phpspy folded-stack parser
 *
 * phpspy prints one folded stack per sample: `main;foo;bar 12`.
 * Counts are attributed to the leaf frame as self time.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CpuHotSpot, CpuProfile } from "../../types/index.js";

/** ASCII whitespace: folded tool output is machine-generated, never unicode-spaced. */
function isFoldedSpace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

function isFoldedDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/** Parse phpspy folded stacks into a CpuProfile */
export function parsePhpSpyFolded(input: string | string[]): CpuProfile {
  const lines = Array.isArray(input) ? input : input.split("\n");
  const stacks = new Map<string, number>();
  const selfWeights = new Map<string, number>();
  let sampleCount = 0;

  // Manual scan instead of trim plus lazy regex plus split: one pass finds
  // the content range, the optional trailing count and the leaf frame.
  for (const raw of lines) {
    let start = 0;
    while (start < raw.length && isFoldedSpace(raw.charCodeAt(start))) {
      start += 1;
    }
    let end = raw.length - 1;
    while (end >= start && isFoldedSpace(raw.charCodeAt(end))) {
      end -= 1;
    }
    if (end < start) {
      continue;
    }
    const firstSemi = raw.indexOf(";", start);
    if (firstSemi === -1 || firstSemi > end) {
      continue;
    }
    let digitsStart = end;
    while (digitsStart >= start && isFoldedDigit(raw.charCodeAt(digitsStart))) {
      digitsStart -= 1;
    }
    let count: number;
    let stackEnd: number;
    if (digitsStart === end) {
      count = 1;
      stackEnd = end;
    } else {
      let separator = digitsStart;
      while (separator >= start && isFoldedSpace(raw.charCodeAt(separator))) {
        separator -= 1;
      }
      if (separator === digitsStart || separator < start) {
        count = 1;
        stackEnd = end;
      } else {
        count = Number.parseInt(raw.slice(digitsStart + 1, end + 1), 10);
        stackEnd = separator;
      }
    }
    if (stackEnd < start) {
      continue;
    }
    const stack = raw.slice(start, stackEnd + 1);
    sampleCount += count;
    stacks.set(stack, (stacks.get(stack) ?? 0) + count);
    const leafMark = raw.lastIndexOf(";", stackEnd);
    const leaf =
      leafMark < start ? stack : raw.slice(leafMark + 1, stackEnd + 1);
    selfWeights.set(leaf, (selfWeights.get(leaf) ?? 0) + count);
  }

  if (sampleCount === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse phpspy output: no folded stacks found",
      [
        "Run `phpspy -p <pid>` manually to inspect its output.",
        "Ensure the target is a PHP-FPM worker, not the master process.",
      ],
    );
  }

  const hotSpots: CpuHotSpot[] = [...selfWeights.entries()]
    .map(([symbol, weight]) => ({
      symbol,
      percentage: (weight / sampleCount) * 100,
      selfPercentage: (weight / sampleCount) * 100,
    }))
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 50);

  return {
    tool: "phpspy",
    durationMs: 0,
    sampleCount,
    foldedStacks: [...stacks.entries()].map(
      ([stack, count]) => `${stack} ${count}`,
    ),
    hotSpots,
  };
}
