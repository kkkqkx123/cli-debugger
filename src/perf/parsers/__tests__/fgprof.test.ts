/**
 * Tests for fgprof folded-stack parsing (format=folded text)
 */

import { describe, expect, it } from "vitest";
import { FGPROF_HZ, fgprofSamplesToMs, parseFgprofFolded } from "../go/fgprof.js";

// Verbatim folded lines from a live fgprof-enabled fixture:
// first frame is the sampled point (runtime.CallersFrames order).
const FOLDED = `runtime.asyncPreempt2;runtime.asyncPreempt;main.busy;main.main;runtime.main;runtime.goexit 31
runtime.gopark;runtime.netpollblock;internal/poll.runtime_pollWait;internal/poll.(*pollDesc).wait;net/http.(*Server).Serve;main.main.func1;runtime.goexit 197
runtime.gopark;time.Sleep;main.main;runtime.main;runtime.goexit 160
`;

describe("parseFgprofFolded", () => {
  it("takes the sampled first frame as the hotspot symbol", () => {
    const profile = parseFgprofFolded(FOLDED, { durationMs: 2000 });
    expect(profile.tool).toBe("fgprof");
    expect(profile.durationMs).toBe(2000);
    expect(profile.foldedStacks).toHaveLength(3);
    const symbols = profile.hotSpots.map((hotSpot) => hotSpot.symbol);
    expect(symbols).toContain("runtime.asyncPreempt2");
    expect(symbols).toContain("runtime.gopark");
    expect(symbols).not.toContain("runtime.goexit");
  });

  it("scales sample counts to wall milliseconds at 99 Hz", () => {
    expect(FGPROF_HZ).toBe(99);
    expect(fgprofSamplesToMs(99)).toBe(1000);
    const profile = parseFgprofFolded(FOLDED);
    expect(profile.totalOffCpuMs).toBeGreaterThan(0);
    const total = profile.hotSpots.reduce((sum, hotSpot) => sum + hotSpot.percentage, 0);
    expect(total).toBeCloseTo(100, 0);
    const parked = profile.hotSpots.find((hotSpot) => hotSpot.symbol === "runtime.gopark");
    expect(parked?.waitReason).toBe("runtime.netpollblock");
  });

  it("fails on non-folded output", () => {
    expect(() => parseFgprofFolded("")).toThrow();
    expect(() => parseFgprofFolded("not a profile\n")).toThrow();
  });
});
