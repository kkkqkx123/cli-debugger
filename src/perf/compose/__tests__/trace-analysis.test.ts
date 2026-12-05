/**
 * Unit tests for Go trace analysis composition (src/perf/compose/trace-analysis.ts)
 *
 * The GoTraceProfiler is mocked so the finding rules can be exercised
 * deterministically without a Go toolchain.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import type { TraceSummary } from "../../types/lang.js";

const traceMock = vi.fn();
const analyzeMock = vi.fn();

vi.mock("../../profilers/go-trace.js", () => ({
  GoTraceProfiler: class {
    trace = traceMock;
    analyze = analyzeMock;
  },
}));

const { traceAnalysis } = await import("../trace-analysis.js");

function summary(overrides: Partial<TraceSummary> = {}): TraceSummary {
  return {
    file: "/tmp/trace.out",
    durationMs: 1000,
    goroutines: { max: 10, created: 2 },
    scheduler: { runnableAvg: 1, latencyP99Ms: 5 },
    gc: { count: 0, totalPauseMs: 0 },
    blocking: [],
    ...overrides,
  } as TraceSummary;
}

const target = { pid: 1, runtime: "go", source: "pid" } as Parameters<typeof traceAnalysis>[0];

beforeEach(() => {
  traceMock.mockReset();
  analyzeMock.mockReset();
});

describe("traceAnalysis", () => {
  it("returns the summary with no findings for a healthy trace", async () => {
    const healthy = summary();
    traceMock.mockResolvedValue(healthy);
    const result = await traceAnalysis(target, { durationMs: 10 });
    expect(result.summary).toEqual(healthy);
    expect(result.findings).toEqual([]);
    expect(traceMock).toHaveBeenCalledWith(target, { durationMs: 10 });
  });

  it("defaults the duration to 5000ms", async () => {
    traceMock.mockResolvedValue(summary());
    await traceAnalysis(target);
    expect(traceMock).toHaveBeenCalledWith(target, { durationMs: 5000 });
  });

  it("uses analyze() when a trace file is provided", async () => {
    analyzeMock.mockResolvedValue(summary());
    const result = await traceAnalysis(target, { file: "/tmp/t.out" });
    expect(analyzeMock).toHaveBeenCalledWith("/tmp/t.out");
    expect(traceMock).not.toHaveBeenCalled();
    expect(result.summary.file).toBe("/tmp/trace.out");
  });

  it("flags GOROUTINE_LEAK above 10000 peak goroutines", async () => {
    traceMock.mockResolvedValue(summary({ goroutines: { max: 12000, created: 12000 } }));
    const result = await traceAnalysis(target, { durationMs: 10 });
    const leak = result.findings.find((f) => f.code === "GOROUTINE_LEAK");
    expect(leak?.severity).toBe("warning");
    expect(leak?.message).toContain("12000");
  });

  it("does not flag goroutines at or below the threshold", async () => {
    traceMock.mockResolvedValue(summary({ goroutines: { max: 10000, created: 5 } }));
    const result = await traceAnalysis(target, { durationMs: 10 });
    expect(result.findings.find((f) => f.code === "GOROUTINE_LEAK")).toBeUndefined();
  });

  it("flags GC_FREQUENT when GC pause share exceeds 10%", async () => {
    traceMock.mockResolvedValue(
      summary({ gc: { count: 20, totalPauseMs: 200 } }), // 200/1000 = 20%
    );
    const result = await traceAnalysis(target, { durationMs: 10 });
    const gc = result.findings.find((f) => f.code === "GC_FREQUENT");
    expect(gc?.severity).toBe("warning");
    expect(gc?.message).toContain("20.0%");
  });

  it("does not flag GC when the share is low or zero", async () => {
    traceMock.mockResolvedValue(summary({ gc: { count: 5, totalPauseMs: 50 } })); // 5%
    let result = await traceAnalysis(target, { durationMs: 10 });
    expect(result.findings.find((f) => f.code === "GC_FREQUENT")).toBeUndefined();
    traceMock.mockResolvedValue(summary({ gc: { count: 0, totalPauseMs: 0 } }));
    result = await traceAnalysis(target, { durationMs: 10 });
    expect(result.findings.find((f) => f.code === "GC_FREQUENT")).toBeUndefined();
  });

  it("flags IO_WAIT_HIGH when the top blocking reason exceeds 30%", async () => {
    traceMock.mockResolvedValue(
      summary({ blocking: [{ reason: "syscall", totalMs: 400 }] }), // 40%
    );
    const result = await traceAnalysis(target, { durationMs: 10 });
    const blocked = result.findings.find((f) => f.code === "IO_WAIT_HIGH");
    expect(blocked?.severity).toBe("warning");
    expect(blocked?.message).toContain("syscall");
  });

  it("does not flag blocking at or below 30%", async () => {
    traceMock.mockResolvedValue(
      summary({ blocking: [{ reason: "chan-receive", totalMs: 300 }] }), // exactly 30%
    );
    const result = await traceAnalysis(target, { durationMs: 10 });
    expect(result.findings.find((f) => f.code === "IO_WAIT_HIGH")).toBeUndefined();
  });

  it("aggregates multiple findings for a pathological trace", async () => {
    traceMock.mockResolvedValue(
      summary({
        goroutines: { max: 20000, created: 20000 },
        gc: { count: 50, totalPauseMs: 500 },
        blocking: [{ reason: "network", totalMs: 800 }],
      }),
    );
    const result = await traceAnalysis(target, { durationMs: 10 });
    expect(result.findings.map((f) => f.code).sort()).toEqual([
      "GC_FREQUENT",
      "GOROUTINE_LEAK",
      "IO_WAIT_HIGH",
    ]);
  });
});
