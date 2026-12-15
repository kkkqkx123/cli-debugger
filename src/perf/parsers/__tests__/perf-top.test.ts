import { describe, it, expect } from "vitest";
import { parsePerfTop } from "../native/perf-top.js";
import { PerfError } from "../../errors.js";

describe("parsePerfTop", () => {
  it("parses tagged kernel and user symbols", () => {
    const output = [
      "   PerfTop:   12345 irqs/sec  kernel: ...",
      "",
      "  12.34%  [kernel]      [k] _raw_spin_lock",
      "   5.00%  libc.so.6     [.] __memmove_avx_unaligned",
      "   1.20%  ./app         [.] compute",
    ].join("\n");
    const profile = parsePerfTop(output, { durationMs: 3000 });
    expect(profile.tool).toBe("perf");
    expect(profile.durationMs).toBe(3000);
    expect(profile.hotSpots.map((entry) => entry.symbol)).toEqual([
      "_raw_spin_lock",
      "__memmove_avx_unaligned",
      "compute",
    ]);
    expect(profile.hotSpots[0]?.percentage).toBe(12.34);
    expect(profile.foldedStacks).toHaveLength(profile.hotSpots.length);
  });

  it("parses untagged rows where the symbol is the whole remainder", () => {
    const profile = parsePerfTop(["  42.00%  hot_function"].join("\n"));
    expect(profile.hotSpots).toEqual([{ symbol: "hot_function", percentage: 42 }]);
  });

  it("ignores headers, comments and blank lines", () => {
    const output = [
      "# comment",
      "Samples: 1K of event 'cpu-clock'",
      "Events: 1200",
      "   9.10%  [.] alpha",
      "",
    ].join("\n");
    const profile = parsePerfTop(output);
    expect(profile.hotSpots).toEqual([{ symbol: "alpha", percentage: 9.1 }]);
  });

  it("sorts hotspots by descending percentage", () => {
    const output = ["   1.00%  low", "   9.99%  high", "   5.00%  mid"].join("\n");
    const profile = parsePerfTop(output);
    expect(profile.hotSpots.map((entry) => entry.symbol)).toEqual(["high", "mid", "low"]);
  });

  it("throws a PerfError when no sample rows are present", () => {
    expect(() => parsePerfTop("PerfTop: no data\n\n")).toThrow(PerfError);
  });
});
