/**
 * Tests for go tool pprof top parsing
 */

import { describe, expect, it } from "vitest";
import { parsePprofTop } from "../go/pprof.js";

const TOP = `File: pprofcpu
Build ID: abc
Type: cpu
Time: 2026-11-30 09:54:15 CST
Duration: 2s, Total samples = 1.49s (74.46%)
Showing nodes accounting for 1.49s, 100% of 1.49s total
      flat  flat%   sum%        cum   cum%
     1.48s 99.33% 99.33%      1.49s   100%  main.busy (inline)
     0.01s  0.67%   100%      0.01s  0.67%  runtime.asyncPreempt
         0     0%   100%      1.49s   100%  main.main
`;

describe("parsePprofTop", () => {
  it("parses hotspot rows and totals", () => {
    const profile = parsePprofTop(TOP, { kind: "cpu", top: 10 });
    expect(profile.kind).toBe("cpu");
    expect(profile.hotSpots.length).toBe(3);
    expect(profile.hotSpots[0]).toMatchObject({
      function: "main.busy (inline)",
      flatPercent: 99.33,
    });
    expect(profile.totalSamples).toContain("1.49s");
    expect(profile.durationMs).toBe(2000);
    expect(profile.foldedStacks.length).toBe(3);
  });

  it("supports top-N truncation", () => {
    const profile = parsePprofTop(TOP, { top: 1 });
    expect(profile.hotSpots).toHaveLength(1);
  });

  it("fails on empty output", () => {
    expect(() => parsePprofTop("")).toThrow();
  });
});
