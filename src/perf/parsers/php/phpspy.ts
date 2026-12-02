/**
 * phpspy folded-stack parser
 *
 * phpspy prints one folded stack per sample: `main;foo;bar 12`.
 * Counts are attributed to the leaf frame as self time.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CpuHotSpot, CpuProfile } from "../../types/index.js";

const FOLDED = /^(.+?)(?:\s+(\d+))?$/;

/** Parse phpspy folded stacks into a CpuProfile */
export function parsePhpSpyFolded(input: string | string[]): CpuProfile {
  const lines = Array.isArray(input) ? input : input.split("\n");
  const stacks = new Map<string, number>();
  const selfWeights = new Map<string, number>();
  let sampleCount = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (line === "" || !line.includes(";")) {
      continue;
    }
    const match = FOLDED.exec(line);
    if (match === null) {
      continue;
    }
    const stack = (match[1] ?? "").trim();
    const count = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
    if (stack === "" || Number.isNaN(count)) {
      continue;
    }
    sampleCount += count;
    stacks.set(stack, (stacks.get(stack) ?? 0) + count);
    const frames = stack.split(";");
    const leaf = frames[frames.length - 1] ?? "unknown";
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
    foldedStacks: [...stacks.entries()].map(([stack, count]) => `${stack} ${count}`),
    hotSpots,
  };
}
