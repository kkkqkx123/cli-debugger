import { describe, it, expect } from "vitest";
import { RESULT_RENDER_SPECS, renderSection } from "../markdown/registry.js";

describe("perf render registry", () => {
  it("registers typed sections for the strongly-typed core kinds", () => {
    expect(RESULT_RENDER_SPECS["cpu.profile"]?.sections[0]?.key).toBe("hotSpots");
    expect(RESULT_RENDER_SPECS["cpu.offcpu"]?.sections[0]?.key).toBe("hotSpots");
    expect(RESULT_RENDER_SPECS["mem.diff"]?.sections[0]?.key).toBe("growth");
    expect(RESULT_RENDER_SPECS["cpu.diff"]?.sections.map((s) => s.key)).toEqual([
      "added",
      "removed",
      "changed",
    ]);
  });

  it("renders cpu.profile hot spots in the legacy two-column layout", () => {
    const section = RESULT_RENDER_SPECS["cpu.profile"]!.sections[0]!;
    const lines = renderSection(
      section,
      [
        { symbol: "a", percentage: 12.5 },
        { symbol: "b", percentage: 3 },
      ],
      10,
    );
    expect(lines[0]).toBe("## CPU hot spots (top 2)");
    expect(lines).toContain("| name | value |");
    expect(lines.some((line) => line.includes("| a | 12.50 |"))).toBe(true);
  });

  it("renders mem.diff growth bytes in human-readable form", () => {
    const section = RESULT_RENDER_SPECS["mem.diff"]!.sections[0]!;
    const lines = renderSection(
      section,
      [{ className: "Foo", instancesDelta: 2, bytesDelta: 2048, growthRate: 0.5 }],
      10,
    );
    expect(lines[0]).toBe("## Heap growth (top 1)");
    expect(lines.some((line) => line.includes("Foo") && line.includes("2.0 KiB"))).toBe(true);
  });

  it("adds a truncation note when rows exceed the requested top", () => {
    const section = RESULT_RENDER_SPECS["cpu.diff"]!.sections[0]!;
    const rows = Array.from({ length: 5 }, (_, i) => ({ symbol: `s${i}`, currentPercent: i }));
    const lines = renderSection(section, rows, 2);
    expect(lines.some((line) => line.includes("3 more (see appendix)"))).toBe(true);
  });

  it("skips non-record entries while keeping the legacy top count", () => {
    const section = RESULT_RENDER_SPECS["cpu.profile"]!.sections[0]!;
    const lines = renderSection(section, [null, { symbol: "x", percentage: 1 }], 10);
    expect(lines[0]).toBe("## CPU hot spots (top 2)");
    expect(lines.filter((line) => line.startsWith("| ")).length).toBe(3);
  });
});
