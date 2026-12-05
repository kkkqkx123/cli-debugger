/**
 * Unit tests for the Finding rule engine (src/perf/compose/rules.ts)
 */

import { describe, expect, it } from "vitest";
import { evaluateRules } from "../rules.js";

describe("evaluateRules", () => {
  it("returns no findings for an empty context", () => {
    expect(evaluateRules({})).toEqual([]);
  });

  it("fires HEAP_USED_HIGH as critical above 0.9", () => {
    const findings = evaluateRules({ heapUsedRatio: 0.95 });
    const heap = findings.filter((f) => f.code === "HEAP_USED_HIGH");
    expect(heap).toHaveLength(1);
    expect(heap[0]?.severity).toBe("critical");
  });

  it("fires only HEAP_NEAR_FULL between 0.7 and 0.9", () => {
    const findings = evaluateRules({ heapUsedRatio: 0.75 });
    expect(findings.map((f) => f.code)).toEqual(["HEAP_NEAR_FULL"]);
    expect(findings[0]?.severity).toBe("warning");
  });

  it("does not fire heap rules below 0.7", () => {
    expect(evaluateRules({ heapUsedRatio: 0.5 })).toEqual([]);
  });

  it("does not double-fire heap rules above 0.9 (NEAR_FULL upper bound)", () => {
    const codes = evaluateRules({ heapUsedRatio: 1 }).map((f) => f.code);
    expect(codes).toContain("HEAP_USED_HIGH");
    expect(codes).not.toContain("HEAP_NEAR_FULL");
  });

  it("fires GC rules on pause percent and total pause", () => {
    const findings = evaluateRules({ gcPausePercent: 25, gcTotalPauseMs: 1500 });
    const codes = findings.map((f) => f.code);
    expect(codes).toContain("GC_PAUSE_PERCENT_HIGH");
    expect(codes).toContain("GC_PAUSE_LONG");
  });

  it("fires THREAD_DEADLOCK when deadlocks reach the threshold", () => {
    const findings = evaluateRules({ deadlocks: 1 });
    const deadlock = findings.find((f) => f.code === "THREAD_DEADLOCK");
    expect(deadlock?.severity).toBe("critical");
    expect(deadlock?.message).toContain("1 deadlock");
  });

  it("fires THREAD_BLOCKED_HOT above the blocked ratio threshold", () => {
    const findings = evaluateRules({ blockedRatio: 0.5 });
    expect(findings.map((f) => f.code)).toEqual(["THREAD_BLOCKED_HOT"]);
  });

  it("fires CPU_SYMBOL_POOR for high unknown ratio", () => {
    const findings = evaluateRules({ unknownRatio: 0.8 });
    const rule = findings.find((f) => f.code === "CPU_SYMBOL_POOR");
    expect(rule?.severity).toBe("info");
    expect(rule?.detail).toContain("debuginfod");
  });

  it("fires LOCK_CONTENTION above threshold", () => {
    const findings = evaluateRules({ lockContentions: 12 });
    expect(findings.map((f) => f.code)).toEqual(["LOCK_CONTENTION"]);
  });

  it("fires OFFCPU_HIGH whenever off-CPU time is present", () => {
    const findings = evaluateRules({ offCpuMs: 1 });
    expect(findings.map((f) => f.code)).toEqual(["OFFCPU_HIGH"]);
    expect(evaluateRules({ offCpuMs: 0 })).toEqual([]);
  });

  it("aggregates multiple simultaneous findings", () => {
    const findings = evaluateRules({
      heapUsedRatio: 0.95,
      gcPausePercent: 50,
      deadlocks: 2,
      blockedRatio: 0.9,
      unknownRatio: 0.9,
      lockContentions: 20,
      offCpuMs: 100,
    });
    expect(findings.length).toBeGreaterThanOrEqual(7);
  });

  it("supports per-rule threshold overrides", () => {
    // Default GC_PAUSE_LONG threshold is 1000ms; lowering it makes 500ms hit
    const findings = evaluateRules({ gcTotalPauseMs: 500 }, { GC_PAUSE_LONG: { threshold: 100 } });
    expect(findings.map((f) => f.code)).toEqual(["GC_PAUSE_LONG"]);
  });

  it("supports per-rule severity overrides", () => {
    const findings = evaluateRules(
      { deadlocks: 1 },
      { THREAD_DEADLOCK: { severity: "warning" } },
    );
    expect(findings[0]?.severity).toBe("warning");
  });

  it("an override can raise a threshold to suppress a rule", () => {
    expect(
      evaluateRules({ deadlocks: 1 }, { THREAD_DEADLOCK: { threshold: 5 } }),
    ).toEqual([]);
  });
});
