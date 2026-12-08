/**
 * Direct unit tests for Markdown table primitives and sections
 */

import { describe, it, expect } from "vitest";
import {
  asArray,
  findNumber,
  findString,
  formatBytes,
  formatCell,
  formatNumber,
  isRecord,
  table,
} from "../markdown/table.js";
import {
  renderDegradations,
  renderDoctorSections,
  renderFindings,
  renderNamedArray,
  renderNextActions,
  renderSummary,
  renderTarget,
  NAMED_ARRAYS,
} from "../markdown/sections.js";
import { formatTrendValue, groupLabel } from "../markdown/index.js";

describe("table primitives", () => {
  it("formats numbers with grouping and decimals", () => {
    expect(formatNumber(1000)).toBe("1,000");
    expect(formatNumber(1.234)).toBe("1.23");
    expect(formatNumber(Number.NaN)).toBe("NaN");
  });

  it("formats bytes with human units and falls back for non-positive input", () => {
    expect(formatBytes(1024)).toBe("1.0 KiB");
    expect(formatBytes(0)).toBe("0");
    expect(formatBytes(-5)).toBe("-5");
  });

  it("escapes pipes and newlines in cells", () => {
    expect(formatCell("a|b")).toBe("a\\|b");
    expect(formatCell("a\nb")).toBe("a b");
    expect(formatCell(undefined)).toBe("-");
    expect(formatCell(null)).toBe("-");
    expect(formatCell(true)).toBe("yes");
    expect(formatCell(false)).toBe("no");
    expect(formatCell({ a: 1 })).toContain("a");
  });

  it("builds GitHub tables and finds scalars", () => {
    const lines = table(["a", "b"], [["1", "2"]]);
    expect(lines[0]).toBe("| a | b |");
    expect(lines[1]).toBe("| --- | --- |");
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(asArray(1)).toEqual([]);
    expect(findNumber({ x: 3 }, ["y", "x"])).toBe(3);
    expect(findNumber({ x: "s" }, ["x"])).toBeUndefined();
    expect(findString({ s: "hi" }, ["missing", "s"])).toBe("hi");
    expect(findString({ s: "" }, ["s"])).toBeUndefined();
  });
});

describe("markdown sections", () => {
  it("renders target and empty target", () => {
    expect(renderTarget({})).toEqual([]);
    expect(renderTarget({ target: { pid: 7 } })[0]).toContain("PID 7");
  });

  it("renders verdict summary and facts", () => {
    const lines = renderSummary({
      verdict: { kind: "bad", confidence: 0.5, summary: "slow" },
      scenario: "checkup",
      durationMs: 120,
    });
    expect(lines.join("\n")).toContain("bad");
    expect(lines.join("\n")).toContain("checkup");
    expect(renderSummary({})).toEqual([]);
  });

  it("renders findings and degradations tables", () => {
    const findings = renderFindings([{ severity: "warning", code: "C", message: "m" }]);
    expect(findings.join("\n")).toContain("C");
    expect(renderFindings([])).toEqual([]);
    const degradations = renderDegradations([{ capability: "jfr", reason: "down" }]);
    expect(degradations.join("\n")).toContain("jfr");
    expect(renderDegradations([])).toEqual([]);
  });

  it("renders named arrays with truncation note", () => {
    const spec = NAMED_ARRAYS.find((entry) => entry.key === "hotSpots")!;
    const value = Array.from({ length: 12 }, (_, index) => ({ symbol: `f${index}`, percentage: index }));
    const lines = renderNamedArray(spec, value, 10);
    expect(lines.join("\n")).toContain("more (see appendix)");
    expect(renderNamedArray(spec, [], 10)).toEqual([]);
    expect(renderNamedArray(spec, ["oops"], 10)).toEqual([]);
  });

  it("renders doctor checks plus tools and next actions", () => {
    const doctor = renderDoctorSections({
      checks: [{ status: "ok", name: "n", detail: "d", fix: "f" }],
      tools: [{ name: "t", available: true, path: "/bin/t" }],
    });
    expect(doctor.join("\n")).toContain("Checks");
    expect(doctor.join("\n")).toContain("Tools");
    expect(renderDoctorSections({})).toEqual([]);
    const actions = renderNextActions({ nextActions: [{ reason: "r", command: "run" }, "plain"] });
    expect(actions.join("\n")).toContain("run");
    expect(renderNextActions({})).toEqual([]);
  });

  it("formats trend values with missing awareness", () => {
    expect(formatTrendValue("rss", 2048)).toContain("KiB");
    expect(formatTrendValue("cpu", 12.345)).toBe("12.35%");
    expect(formatTrendValue("gcPause", 3.25)).toBe("3.3 ms");
    expect(formatTrendValue("other", 3)).toBe("3");
    expect(formatTrendValue("rss", undefined)).toBe("n/a");
    expect(formatTrendValue("rss", 10, "notApplicable")).toBe("n/a");
    expect(groupLabel("diagnostics")).toBe("diagnostics");
  });
});
