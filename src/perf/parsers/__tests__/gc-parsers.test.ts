/**
 * Tests for the python.gc and go.gctrace parsers
 *
 * Positive cases use realistic toolchain output shapes; negative cases
 * are derived from the input grammars (absent fields, malformed JSON,
 * non-matching stderr lines, mixed program output around the JSON).
 */

import { describe, expect, it } from "vitest";
import { parsePythonGcStats, extractPythonGcJson } from "../../parsers/python/gc-stats.js";
import { parseGctrace, parseGctraceEvents } from "../../parsers/go/gctrace.js";
import { PerfError, PerfErrorCode } from "../../errors.js";

describe("python.gc parser (gc-stats)", () => {
  const VALID = JSON.stringify({
    generations: [
      { collections: 10, collected: 120, uncollectable: 0 },
      { collections: 3, collected: 45, uncollectable: 2 },
      { collections: 1, collected: 9, uncollectable: 0 },
    ],
    counts: [312, 2, 1],
    thresholds: [700, 10, 10],
    totalObjects: 4213,
    topTypes: [
      { type: "dict", count: 900 },
      { type: "list", count: 300 },
    ],
  });

  it("sums generation collections into totalGcCount", () => {
    const result = parsePythonGcStats(VALID);
    expect(result.runtime).toBe("python");
    expect(result.totalGcCount).toBe(14);
    expect(result.totalPauseMs).toBe(0);
    expect(result.avgPauseMs).toBe(0);
    expect(result.maxPauseMs).toBe(0);
    expect(result.pausePercent).toBe(0);
  });

  it("reports an info GC_SUMMARY finding with top types detail", () => {
    const result = parsePythonGcStats(VALID);
    const summary = result.findings.find((f) => f.code === "GC_SUMMARY");
    expect(summary?.severity).toBe("info");
    expect(summary?.message).toContain("14 collections");
    expect(summary?.detail).toContain("thresholds=[700,10,10]");
    expect(summary?.detail).toContain("dict:900");
  });

  it("raises GC_UNCOLLECTABLE when uncollectable objects were reclaimed", () => {
    const result = parsePythonGcStats(VALID);
    const finding = result.findings.find((f) => f.code === "GC_UNCOLLECTABLE");
    expect(finding?.severity).toBe("warning");
    expect(finding?.message).toContain("2 uncollectable");
  });

  it("extracts the JSON line from mixed program stderr output", () => {
    const mixed = `hello from the program\nTraceback-free output\n${VALID}\nmore output`;
    expect(extractPythonGcJson(mixed)).toBe(VALID);
    expect(parsePythonGcStats(mixed).totalGcCount).toBe(14);
  });

  it("rejects stderr with no JSON object line", () => {
    expect(() => parsePythonGcStats("plain output\nno json here")).toThrow(PerfError);
    try {
      parsePythonGcStats("plain output");
      expect.unreachable();
    } catch (error) {
      expect((error as PerfError).code).toBe(PerfErrorCode.OutputParseError);
    }
  });

  it("rejects malformed JSON and missing generations", () => {
    expect(() => parsePythonGcStats("{not json}")).toThrow(PerfError);
    expect(() => parsePythonGcStats(JSON.stringify({ totalObjects: 3 }))).toThrow(
      /missing the generations array/,
    );
  });

  it("treats non-numeric generation fields as zero rather than crashing", () => {
    const doc = JSON.stringify({ generations: [{}, {}] });
    const result = parsePythonGcStats(doc);
    expect(result.totalGcCount).toBe(0);
  });

  it("does not warn on a healthy object count", () => {
    const result = parsePythonGcStats(VALID);
    expect(result.findings.find((f) => f.code === "GC_OBJECT_COUNT_HIGH")).toBeUndefined();
  });
});

describe("go.gctrace parser (gctrace)", () => {
  // Real Go 1.21 runtime shapes; the trailing fields (goal, stacks,
  // globals, P count) vary by version and must not break the match.
  const LINE_1 =
    "gc 1 @0.013s 1%: 0.016+0.36+0.019 ms clock, 0.20+0.10/0.36/0+0.12 ms cpu, 4->4->1 MB, 4 MB goal, 8 P";
  const LINE_2 =
    "gc 2 @0.250s 3%: 0.030+1.2+0.041 ms clock, 0.24+0.21/1.1/0+0.20 ms cpu, 4->5->2 MB, 5 MB goal, 8 P";
  // Go 1.14-era shape without the stacks/globals fields.
  const LINE_OLD =
    "gc 3 @2.012s 22%: 0.018+1.3+0.022 ms clock, 0.20+1.1/2.4/0+0.17 ms cpu, 5->6->2 MB, 6 MB goal, 8 P";

  it("extracts one event per gc line, ignoring unrelated stderr", () => {
    const stderr = `program start\n${LINE_1}\nwarning: something\n${LINE_2}\n`;
    const events = parseGctraceEvents(stderr);
    expect(events.length).toBe(2);
    expect(events[0]).toMatchObject({
      cycle: 1,
      atSeconds: 0.013,
      percent: 1,
      sweepMs: 0.016,
      markMs: 0.36,
      termMs: 0.019,
      heapBeforeMb: 4,
      heapAfterMb: 4,
      heapLiveMb: 1,
    });
    expect(events[1]!.cycle).toBe(2);
  });

  it("matches the Go 1.14-era line shape", () => {
    const events = parseGctraceEvents(LINE_OLD);
    expect(events.length).toBe(1);
    expect(events[0]!.cycle).toBe(3);
    expect(events[0]!.heapLiveMb).toBe(2);
  });

  it("rejects output with no gc trace lines", () => {
    try {
      parseGctrace("no gc lines here\njust program output");
      expect.unreachable();
    } catch (error) {
      expect((error as PerfError).code).toBe(PerfErrorCode.OutputParseError);
      expect((error as PerfError).suggestions.join(" ")).toContain("at least one GC");
    }
  });

  it("computes STW pauses as sweep+termination phases", () => {
    const result = parseGctrace(`${LINE_1}\n${LINE_2}`);
    // Event 1 STW = 0.016+0.019 = 0.035; event 2 STW = 0.030+0.041 = 0.071
    expect(result.totalGcCount).toBe(2);
    expect(result.totalPauseMs).toBeCloseTo(0.106, 6);
    expect(result.avgPauseMs).toBeCloseTo(0.053, 6);
    expect(result.maxPauseMs).toBeCloseTo(0.071, 6);
    // pausePercent comes from the last line's cumulative runtime share
    expect(result.pausePercent).toBe(3);
  });

  it("marks GC CPU share above 20% as critical", () => {
    const result = parseGctrace(LINE_OLD);
    const finding = result.findings.find((f) => f.code === "GC_PAUSE_PERCENT_HIGH");
    expect(finding?.severity).toBe("critical");
    expect(finding?.message).toContain("22%");
  });

  it("marks GC CPU share above 10% as a warning", () => {
    const line = "gc 1 @0.013s 15%: 0.016+0.36+0.019 ms clock, 0.20+0.10/0.36/0+0.12 ms cpu, 4->4->1 MB, 4 MB goal, 8 P";
    const result = parseGctrace(line);
    const finding = result.findings.find((f) => f.code === "GC_PAUSE_PERCENT_ELEVATED");
    expect(finding?.severity).toBe("warning");
    expect(result.findings.find((f) => f.code === "GC_PAUSE_PERCENT_HIGH")).toBeUndefined();
  });

  it("warns when a single STW pause exceeds 10 ms", () => {
    const line = "gc 1 @0.013s 5%: 0.016+0.36+15.2 ms clock, 0.20+0.10/0.36/0+0.12 ms cpu, 4->4->1 MB, 4 MB goal, 8 P";
    const result = parseGctrace(line);
    const finding = result.findings.find((f) => f.code === "GC_STW_LONG");
    expect(finding?.severity).toBe("warning");
    expect(result.maxPauseMs).toBeGreaterThan(10);
  });

  it("keeps a healthy run free of warnings", () => {
    const result = parseGctrace(`${LINE_1}\n${LINE_2}`);
    expect(
      result.findings.filter((f) => f.severity === "warning" || f.severity === "critical"),
    ).toHaveLength(0);
  });
});
