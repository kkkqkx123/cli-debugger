/**
 * Tests for cProfile pstats parsing
 */

import { describe, expect, it } from "vitest";
import { parsePstats } from "../python/pstats.js";

const PSTATS = `Sun Nov 30 10:00:00 2026    profile.prof

         10 function calls in 0.050 seconds

   Ordered by: cumulative time

   ncalls  tottime  percall  cumtime  percall filename:lineno(function)
        1    0.000    0.000    0.050    0.050 script.py:1(<module>)
        5    0.030    0.006    0.030    0.006 script.py:10(work)
        4    0.020    0.005    0.020    0.005 script.py:20(helper)
`;

describe("parsePstats", () => {
  it("parses function rows sorted by cumtime", () => {
    const profile = parsePstats(PSTATS, { top: 10 });
    expect(profile.tool).toBe("cProfile");
    expect(profile.hotSpots.length).toBe(3);
    expect(profile.hotSpots[0]?.function).toContain("script.py:1");
    expect(profile.foldedStacks.length).toBe(3);
  });

  it("supports top-N truncation", () => {
    const profile = parsePstats(PSTATS, { top: 1 });
    expect(profile.hotSpots).toHaveLength(1);
  });

  it("fails on empty output", () => {
    expect(() => parsePstats("")).toThrow();
  });
});
