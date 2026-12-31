/**
 * native.ftrace dispatcher tests
 *
 * Covers remote support declaration, target requirement and routing to the
 * analyzer with tracer/duration defaults.
 */

import { describe, expect, it, vi } from "vitest";
import {
  capabilityNeedsTarget,
  dispatchPerfCapability,
  REMOTE_SUPPORT,
} from "../dispatch.js";
import type { PerfAnalyzer } from "../analysis/analyzer.js";

const RESULT = {
  tool: "trace-cmd" as const,
  tracer: "function_graph" as const,
  durationMs: 0,
  totalEvents: 0,
  functions: [],
};

describe("native.ftrace capability", () => {
  it("declares remote runner support and a target requirement", () => {
    expect(REMOTE_SUPPORT["native.ftrace"]).toMatchObject({
      ssh: true,
      daemon: true,
      runner: true,
    });
    expect(capabilityNeedsTarget("native.ftrace")).toBe(true);
  });

  it("routes the explicit tracer and duration", async () => {
    const ftrace = vi.fn(async () => RESULT);
    const analyzer = { config: {}, native: { ftrace } } as unknown as PerfAnalyzer;
    const target = { pid: 99, runtime: "native", source: "pid" } as never;
    await dispatchPerfCapability(analyzer, "native.ftrace", target, {
      tracer: "function",
      durationMs: 1000,
    });
    expect(ftrace).toHaveBeenCalledWith(target, {
      tracer: "function",
      durationMs: 1000,
    });
  });

  it("defaults to function_graph and 5000ms", async () => {
    const ftrace = vi.fn(async () => RESULT);
    const analyzer = { config: {}, native: { ftrace } } as unknown as PerfAnalyzer;
    const target = { pid: 99, runtime: "native", source: "pid" } as never;
    await dispatchPerfCapability(analyzer, "native.ftrace", target, {});
    expect(ftrace).toHaveBeenCalledWith(target, {
      tracer: "function_graph",
      durationMs: 5000,
    });
  });

  it("rejects a missing target", async () => {
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    await expect(
      dispatchPerfCapability(analyzer, "native.ftrace", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_target" });
  });
});
