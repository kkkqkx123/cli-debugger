/**
 * Tests for V8 cpuprofile and Node GC log parsing
 */

import { describe, expect, it } from "vitest";
import { nodeHotSpots, parseNodeCpuProfile } from "../node/node-cpuprofile.js";
import { parseNodeGcLog } from "../node/node-gc.js";

const PROFILE = JSON.stringify({
  nodes: [
    {
      id: 1,
      callFrame: { functionName: "(root)", url: "", lineNumber: -1 },
      hitCount: 0,
      children: [2, 3],
    },
    {
      id: 2,
      callFrame: { functionName: "(idle)", url: "", lineNumber: -1 },
      hitCount: 2,
    },
    {
      id: 3,
      callFrame: { functionName: "main", url: "app.js", lineNumber: 10 },
      hitCount: 0,
      children: [4],
    },
    {
      id: 4,
      callFrame: { functionName: "work", url: "app.js", lineNumber: 5 },
      hitCount: 0,
    },
  ],
  samples: [2, 2, 4, 4, 4],
  timeDeltas: [100, 100, 100, 100, 100],
});

const GC_LOG = `[134568:0x1]       26 ms: Scavenge 4.8 (5.4) -> 3.9 (5.6) MB, pooled: 0.0 MB, 3.89 / 0.00 ms (average mu = 1.000) allocation failure;
[134568:0x1]       30 ms: MarkSweepCompact 5.0 (6.0) -> 4.0 (6.5) MB, pooled: 0.0 MB, 5.00 / 0.00 ms (average mu = 1.000) allocation failure;
`;

describe("parseNodeCpuProfile", () => {
  it("builds folded stacks from samples", () => {
    const profile = parseNodeCpuProfile(PROFILE);
    expect(profile.nodes).toHaveLength(4);
    expect(profile.samples).toHaveLength(5);
    expect(profile.foldedStacks.length).toBeGreaterThan(0);
    const hot = nodeHotSpots(profile);
    expect(hot[0]?.symbol).toContain("work");
    expect(hot[0]?.percentage).toBeCloseTo(60);
  });

  it("fails on invalid JSON", () => {
    expect(() => parseNodeCpuProfile("not json")).toThrow();
  });
});

describe("parseNodeGcLog", () => {
  it("parses trace-gc events", () => {
    const events = parseNodeGcLog(GC_LOG);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: "Scavenge", pauseMs: 3.89 });
    expect(events[1]?.type).toBe("MarkSweepCompact");
  });

  it("fails when no events exist", () => {
    expect(() => parseNodeGcLog("no gc here")).toThrow();
  });
});
