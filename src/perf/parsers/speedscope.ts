/**
 * speedscope JSON parser
 *
 * Shared by .NET (dotnet-trace), Ruby (rbspy) and Dart. Converts sampled
 * profiles into folded stacks plus self-time hotspots for CpuProfile.
 */

import { PerfError, PerfErrorCode } from "../errors.js";
import type { CpuHotSpot } from "../types.js";

/** One frame in the speedscope shared frame table */
export interface SpeedscopeFrame {
  name?: string;
  file?: string;
  line?: number;
}

/** One sampled profile */
export interface SpeedscopeProfile {
  type?: string;
  samples?: number[][];
  weights?: number[];
  endValue?: number;
}

/** speedscope document subset used by the parser */
export interface SpeedscopeFile {
  shared?: { frames?: SpeedscopeFrame[] };
  profiles?: SpeedscopeProfile[];
  exporter?: string;
  name?: string;
}

/** Parsed speedscope summary */
export interface ParsedSpeedscope {
  foldedStacks: string[];
  hotSpots: CpuHotSpot[];
  sampleCount: number;
  durationMs: number;
}

function frameName(frame: SpeedscopeFrame | undefined, index: number): string {
  const name = frame?.name?.trim();
  if (name !== undefined && name !== "") {
    return name;
  }
  return `frame_${index}`;
}

/**
 * Parse a speedscope JSON document or string into folded stacks.
 *
 * Frame weights are attributed to the leaf frame (self time) and folded
 * stack lines carry the sample weight as the trailing count.
 */
export function parseSpeedscope(input: string | SpeedscopeFile): ParsedSpeedscope {
  let document: SpeedscopeFile;
  if (typeof input === "string") {
    try {
      document = JSON.parse(input) as SpeedscopeFile;
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "Failed to parse speedscope JSON",
        ["Check that the file is a valid speedscope profile."],
        { cause: error },
      );
    }
  } else {
    document = input;
  }

  const frames = document.shared?.frames ?? [];
  const profiles = document.profiles ?? [];
  if (profiles.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "speedscope profile contains no profiles",
      ["Re-export the profile with --format speedscope."],
    );
  }

  const folded = new Map<string, number>();
  const selfWeights = new Map<string, number>();
  let sampleCount = 0;
  let totalWeight = 0;

  for (const profile of profiles) {
    const samples = profile.samples ?? [];
    const weights = profile.weights ?? [];
    for (let index = 0; index < samples.length; index += 1) {
      const stack = samples[index] ?? [];
      if (stack.length === 0) {
        continue;
      }
      const weight = weights[index] ?? 1;
      sampleCount += 1;
      totalWeight += weight;
      const names = stack.map((frameIndex, position) =>
        frameName(frames[frameIndex], position),
      );
      const line = `${names.join(";")} ${weight}`;
      folded.set(line, (folded.get(line) ?? 0) + weight);
      const leaf = names[names.length - 1] ?? "unknown";
      selfWeights.set(leaf, (selfWeights.get(leaf) ?? 0) + weight);
    }
  }

  if (sampleCount === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "speedscope profile contains no samples",
      ["Check that sampling was enabled for the whole recording."],
    );
  }

  const hotSpots: CpuHotSpot[] = [...selfWeights.entries()]
    .map(([symbol, weight]) => ({
      symbol,
      percentage: totalWeight === 0 ? 0 : (weight / totalWeight) * 100,
    }))
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 50);

  return {
    foldedStacks: [...folded.entries()].map(
      ([stack, weight]) => `${stack.replace(/ \d+$/, "")} ${weight}`,
    ),
    hotSpots,
    sampleCount,
    durationMs: totalWeight,
  };
}
