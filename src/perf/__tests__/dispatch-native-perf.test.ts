/**
 * Native perf dispatcher tests
 *
 * Covers perf annotate / script / trace routing, the target-free vs
 * target-bound split, remote support declarations and the negative paths.
 */

import { describe, expect, it, vi } from "vitest";
import {
  capabilityNeedsTarget,
  dispatchPerfCapability,
  REMOTE_SUPPORT,
} from "../dispatch.js";
import type { PerfAnalyzer } from "../analysis/analyzer.js";

const ANNOTATE_RESULT = {
  tool: "perf" as const,
  durationMs: 0,
  function: "main",
  sampleCount: 4,
  lines: [],
  sourceSummary: [],
  hotSpots: [],
};

describe("Native perf capabilities", () => {
  it("splits target-free exports from target-bound tracing", () => {
    expect(capabilityNeedsTarget("native.annotate")).toBe(false);
    expect(capabilityNeedsTarget("native.perf.script")).toBe(false);
    expect(capabilityNeedsTarget("native.perf.trace")).toBe(true);
  });

  it("declares remote runner and artifact support", () => {
    expect(REMOTE_SUPPORT["native.annotate"]).toMatchObject({
      ssh: true,
      daemon: true,
      runner: true,
      artifacts: true,
    });
    expect(REMOTE_SUPPORT["native.perf.script"]).toMatchObject({
      runner: true,
      artifacts: true,
    });
    expect(REMOTE_SUPPORT["native.perf.trace"]).toMatchObject({
      ssh: true,
      daemon: true,
      runner: true,
    });
  });

  it("routes native.annotate with a perf.data file and symbol", async () => {
    const annotate = vi.fn(async () => ANNOTATE_RESULT);
    const analyzer = {
      config: {},
      native: { annotate },
    } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(
      analyzer,
      "native.annotate",
      undefined,
      { file: "perf.data", symbol: "main" },
    )) as typeof ANNOTATE_RESULT;
    expect(annotate).toHaveBeenCalledWith({
      dataFile: "perf.data",
      symbol: "main",
    });
    expect(result.tool).toBe("perf");
    await expect(
      dispatchPerfCapability(analyzer, "native.annotate", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });

  it("defaults perf script to folded output and forwards raw mode", async () => {
    const perfScript = vi.fn(async () => ({
      tool: "perf" as const,
      durationMs: 0,
      mode: "folded" as const,
      eventCount: 0,
      sampleCount: 0,
      foldedStacks: [],
    }));
    const analyzer = {
      config: {},
      native: { perfScript },
    } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "native.perf.script", undefined, {
      file: "perf.data",
    });
    expect(perfScript).toHaveBeenCalledWith({
      dataFile: "perf.data",
      mode: "folded",
    });
    await dispatchPerfCapability(analyzer, "native.perf.script", undefined, {
      file: "perf.data",
      scriptFormat: "raw",
    });
    expect(perfScript).toHaveBeenLastCalledWith({
      dataFile: "perf.data",
      mode: "raw",
    });
    await expect(
      dispatchPerfCapability(analyzer, "native.perf.script", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });

  it("routes perf trace through the target and rejects a missing target", async () => {
    const perfTrace = vi.fn(async () => ({
      tool: "perf" as const,
      durationMs: 1000,
      totalCalls: 0,
      syscalls: [],
      events: [],
    }));
    const analyzer = {
      config: {},
      native: { perfTrace },
    } as unknown as PerfAnalyzer;
    const target = { pid: 3421, runtime: "native", source: "pid" } as never;
    await dispatchPerfCapability(analyzer, "native.perf.trace", target, {
      durationMs: 1000,
    });
    expect(perfTrace).toHaveBeenCalledWith(target, { durationMs: 1000 });
    await expect(
      dispatchPerfCapability(analyzer, "native.perf.trace", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_target" });
  });
});