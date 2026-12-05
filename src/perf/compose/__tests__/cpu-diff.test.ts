/**
 * Unit tests for CPU profile diffing (src/perf/compose/cpu-diff.ts)
 */

import { describe, expect, it } from "vitest";
import { cpuDiff } from "../cpu-diff.js";
import type { CpuProfile } from "../../types/index.js";

function profile(entries: Array<[symbol: string, percentage: number]>): CpuProfile {
  return {
    hotSpots: entries.map(([symbol, percentage]) => ({ symbol, percentage })),
  } as CpuProfile;
}

describe("cpuDiff", () => {
  it("reports added hot spots present only in current", () => {
    const result = cpuDiff(profile([["a", 10]]), profile([["a", 10], ["b", 5]]));
    expect(result.added).toEqual([{ symbol: "b", currentPercent: 5 }]);
    expect(result.removed).toEqual([]);
    expect(result.changed).toEqual([]);
  });

  it("reports removed hot spots present only in baseline", () => {
    const result = cpuDiff(profile([["a", 10], ["gone", 6]]), profile([["a", 10]]));
    expect(result.removed).toEqual([{ symbol: "gone", baselinePercent: 6 }]);
  });

  it("reports changed shares as signed deltas sorted by magnitude", () => {
    const baseline = profile([["x", 10], ["y", 20], ["z", 30]]);
    const current = profile([["x", 16], ["y", 14], ["z", 29]]);
    const result = cpuDiff(baseline, current);
    expect(result.changed).toEqual([
      { symbol: "x", deltaPercent: 6 },
      { symbol: "y", deltaPercent: -6 },
      { symbol: "z", deltaPercent: -1 },
    ]);
  });

  it("filters small additions below minDeltaPercent", () => {
    const result = cpuDiff(profile([]), profile([["tiny", 0.5]]));
    expect(result.added).toEqual([]);
  });

  it("does not report removed symbols below minDeltaPercent", () => {
    const result = cpuDiff(profile([["tiny", 0.5]]), profile([]));
    expect(result.removed).toEqual([]);
  });

  it("respects the minDeltaPercent option", () => {
    const result = cpuDiff(profile([["x", 10]]), profile([["x", 12]]), { minDeltaPercent: 5 });
    expect(result.changed).toEqual([]);
    const result2 = cpuDiff(profile([["x", 10]]), profile([["x", 16]]), { minDeltaPercent: 5 });
    expect(result2.changed).toEqual([{ symbol: "x", deltaPercent: 6 }]);
  });

  it("truncates results to the top option", () => {
    const baseline = profile([]);
    const current = profile([["a", 10], ["b", 9], ["c", 8]]);
    const result = cpuDiff(baseline, current, { top: 2 });
    expect(result.added).toHaveLength(2);
    expect(result.added.map((a) => a.symbol)).toEqual(["a", "b"]);
  });

  it("emits CPU_REGRESSION when the worst delta exceeds 5%", () => {
    const result = cpuDiff(profile([["hot", 10]]), profile([["hot", 40]]));
    const regression = result.findings.find((f) => f.code === "CPU_REGRESSION");
    expect(regression?.severity).toBe("warning");
    expect(regression?.message).toContain("hot");
    expect(regression?.message).toContain("30.0%");
  });

  it("does not emit CPU_REGRESSION for deltas at or below 5%", () => {
    const result = cpuDiff(profile([["hot", 10]]), profile([["hot", 15]]));
    expect(result.findings.find((f) => f.code === "CPU_REGRESSION")).toBeUndefined();
  });

  it("emits CPU_NEW_HOTSPOT when new hot spots appear", () => {
    const result = cpuDiff(profile([]), profile([["new1", 8], ["new2", 7], ["new3", 6], ["new4", 5], ["new5", 4], ["new6", 3]]));
    const hotspot = result.findings.find((f) => f.code === "CPU_NEW_HOTSPOT");
    expect(hotspot?.severity).toBe("info");
    // detail lists at most 5 symbols
    expect(hotspot?.detail?.split(", ")).toHaveLength(5);
    expect(hotspot?.message).toContain("6 new hot spot(s)");
  });

  it("returns no findings for identical profiles", () => {
    const p = profile([["a", 10]]);
    expect(cpuDiff(p, p).findings).toEqual([]);
    expect(cpuDiff(p, p).added).toEqual([]);
    expect(cpuDiff(p, p).removed).toEqual([]);
    expect(cpuDiff(p, p).changed).toEqual([]);
  });
});
