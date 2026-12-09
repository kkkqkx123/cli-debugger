/**
 * fgprof folded-stack parser (GET /debug/fgprof?seconds=N&format=folded)
 *
 * fgprof samples every goroutine at 99 Hz and renders one
 * `outer;...;sampled count` line per distinct stack. Frames follow
 * runtime.CallersFrames order, so the sampled function is the FIRST frame:
 * `runtime.gopark` heads every parked stack while `runtime.asyncPreempt*`
 * heads on-CPU stacks. Counts are samples, scaled to milliseconds here so
 * OffCpuProfile carries wall time; foldedStacks keep the raw sample counts.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { OffCpuProfile } from "../../types/index.js";

/** Nominal fgprof sampling rate: one wall-clock sample per ~10.1 ms */
export const FGPROF_HZ = 99;

/** Scale fgprof sample counts to milliseconds at the nominal rate */
export function fgprofSamplesToMs(samples: number): number {
  return Math.round(((samples * 1000) / FGPROF_HZ) * 100) / 100;
}

/** Parse fgprof folded text into an OffCpuProfile */
export function parseFgprofFolded(
  output: string,
  options: { durationMs?: number } = {},
): OffCpuProfile {
  const foldedStacks: string[] = [];
  const counts = new Map<string, { samples: number; waitReason?: string }>();

  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    const split = line.lastIndexOf(" ");
    if (split < 0) {
      continue;
    }
    const stack = line.slice(0, split);
    const samples = Number.parseInt(line.slice(split + 1), 10);
    if (stack === "" || Number.isNaN(samples) || samples <= 0) {
      continue;
    }
    foldedStacks.push(line);
    const frames = stack.split(";");
    const symbol = frames[0] ?? stack;
    const waitReason =
      symbol === "runtime.gopark" &&
      frames[1] !== undefined &&
      frames[1] !== ""
        ? frames[1]
        : undefined;
    const entry = counts.get(symbol) ?? { samples: 0, waitReason };
    entry.samples += samples;
    if (entry.waitReason === undefined) {
      entry.waitReason = waitReason;
    }
    counts.set(symbol, entry);
  }

  if (foldedStacks.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse fgprof folded output: no stacks found",
      [
        "Check that the target registered github.com/felixge/fgprof on /debug/fgprof.",
        "Fetch /debug/fgprof?seconds=1&format=folded manually to inspect the output.",
      ],
    );
  }

  let totalMs = 0;
  const hotSpots = [...counts.entries()].map(([symbol, value]) => {
    const offCpuMs = fgprofSamplesToMs(value.samples);
    totalMs += offCpuMs;
    return {
      symbol,
      offCpuMs,
      percentage: 0,
      ...(value.waitReason === undefined
        ? {}
        : { waitReason: value.waitReason }),
    };
  });
  for (const hotSpot of hotSpots) {
    hotSpot.percentage =
      totalMs === 0 ? 0 : Math.round((hotSpot.offCpuMs / totalMs) * 10000) / 100;
  }
  hotSpots.sort((left, right) => right.offCpuMs - left.offCpuMs);
  return {
    tool: "fgprof",
    durationMs: options.durationMs ?? 0,
    totalOffCpuMs: Math.round(totalMs * 100) / 100,
    hotSpots,
    foldedStacks,
  };
}
