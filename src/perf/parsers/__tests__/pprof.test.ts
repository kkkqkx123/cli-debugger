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

// Verbatim `go tool pprof -top` output for an idle block profile: the
// toolchain reports zero totals with a header row and no data rows.
const EMPTY_DELAY = `File: pprof_program
Build ID: 272d35319526c95534453a9b7a2ff50c24b3c9dd
Type: delay
Time: 2026-12-09 13:50:27 CST
Showing nodes accounting for 0, 0% of 0 total
      flat  flat%   sum%        cum   cum%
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

  it("returns a no-output profile for empty delay profiles", () => {
    const profile = parsePprofTop(EMPTY_DELAY, {
      kind: "block",
      profileFile: "/tmp/block.pprof",
    });
    expect(profile.kind).toBe("block");
    expect(profile.hotSpots).toEqual([]);
    expect(profile.totalSamples).toBe("no output");
    expect(profile.foldedStacks).toEqual([]);
    expect(profile.profileFile).toBe("/tmp/block.pprof");
  });

  it("fails on empty output", () => {
    expect(() => parsePprofTop("")).toThrow();
  });
});
