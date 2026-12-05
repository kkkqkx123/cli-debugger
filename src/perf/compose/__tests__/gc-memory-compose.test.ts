/**
 * Unit tests for GC and memory composition workflows
 * (src/perf/compose/gc-analysis.ts, memory-profile.ts)
 *
 * The runtime provider and the underlying analyzers are mocked so the
 * delegation, mapping and fail-fast branches are covered deterministically.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PerfError } from "../../errors.js";
import { resolveRuntimeProvider } from "../../runtime/index.js";

const gcMock = vi.fn();
const memoryMock = vi.fn();
const sampleRemoteMock = vi.fn();
const sampleMock = vi.fn();
const summaryMock = vi.fn();
const histogramMock = vi.fn();
const massifMock = vi.fn();

vi.mock("../../runtime/index.js", () => ({
  resolveRuntimeProvider: vi.fn(() => ({
    runtime: "jvm",
    gc: gcMock,
    memory: memoryMock,
  })),
}));

vi.mock("../../analysis/gc.js", () => ({
  GcMonitor: class {
    sampleRemote = sampleRemoteMock;
    sample = sampleMock;
  },
}));

vi.mock("../../analysis/heap.js", () => ({
  HeapAnalyzer: class {
    summary = summaryMock;
    histogram = histogramMock;
  },
}));

vi.mock("../../analysis/memory.js", () => ({
  MemoryAnalyzer: class {
    massif = massifMock;
  },
}));

const { gcAnalysis } = await import("../gc-analysis.js");
const { memoryProfile } = await import("../memory-profile.js");

const jvmTarget = { pid: 1, runtime: "jvm", source: "pid" } as never;
const nativeTarget = { pid: 2, runtime: "native", source: "pid" } as never;

const gcStats = {
  samples: [],
  avgMinorGcMs: 10,
  avgMajorGcMs: 250,
  totalGcCount: 4,
  totalGcTimeMs: 3000,
};

beforeEach(() => {
  gcMock.mockReset();
  memoryMock.mockReset();
  sampleRemoteMock.mockReset();
  sampleMock.mockReset();
  summaryMock.mockReset();
  histogramMock.mockReset();
  massifMock.mockReset();
  // Default provider registration is empty; tests opt in per branch
  vi.mocked(resolveRuntimeProvider).mockReset();
  vi.mocked(resolveRuntimeProvider).mockReturnValue(undefined);
});

describe("gcAnalysis", () => {
  it("returns the provider result verbatim when one is available", async () => {
    vi.mocked(resolveRuntimeProvider).mockReturnValue({
      runtime: "jvm",
      gc: gcMock.mockResolvedValue({
        runtime: "jvm",
        totalGcCount: 7,
        totalPauseMs: 700,
        avgPauseMs: 100,
        maxPauseMs: 200,
        pausePercent: 7,
        findings: [],
      }),
    });
    const result = await gcAnalysis(jvmTarget, { durationMs: 1000 });
    expect(result.totalGcCount).toBe(7);
    expect(gcMock).toHaveBeenCalledWith(
      jvmTarget,
      { durationMs: 1000 },
      expect.objectContaining({ config: {} }),
    );
  });

  it("rejects JMX service URLs with jstatd guidance", async () => {
    await expect(
      gcAnalysis(
        { pid: 0, runtime: "jvm", source: "endpoint", remote: true, jmxEndpoint: "service:jmx:rmi:///jndi/rmi://h:9999/jmxrmi" } as never,
      ),
    ).rejects.toThrow(PerfError);
    await expect(
      gcAnalysis(
        { pid: 0, runtime: "jvm", source: "endpoint", remote: true, jmxEndpoint: "service:jmx:rmi:///jndi/rmi://h:9999/jmxrmi" } as never,
      ),
    ).rejects.toThrow(/jstatd endpoint/);
  });

  it("samples remote GC statistics through jstatd endpoints", async () => {
    sampleRemoteMock.mockResolvedValue(gcStats);
    const result = await gcAnalysis(
      { pid: 0, runtime: "jvm", source: "endpoint", remote: true, jmxEndpoint: "jstatd://h:1099/7" } as never,
      { durationMs: 10000 },
    );
    expect(result.totalGcCount).toBe(4);
    expect(result.maxPauseMs).toBe(250);
    expect(result.pausePercent).toBe(30);
    // 30% share exceeds the critical threshold
    expect(result.findings[0]?.code).toBe("GC_PAUSE_PERCENT_HIGH");
  });

  it("flags GC_FREQUENT between 10% and 20% pause share", async () => {
    sampleRemoteMock.mockResolvedValue({ ...gcStats, totalGcTimeMs: 1500 });
    const result = await gcAnalysis(
      { pid: 0, runtime: "jvm", source: "endpoint", remote: true, jmxEndpoint: "jstatd://h/7" } as never,
      { durationMs: 10000 },
    );
    expect(result.findings[0]?.code).toBe("GC_FREQUENT");
    expect(result.findings[0]?.severity).toBe("warning");
  });

  it("samples local JVM GC statistics when no provider exists", async () => {
    sampleMock.mockResolvedValue(gcStats);
    const result = await gcAnalysis(jvmTarget, { durationMs: 10000 });
    expect(sampleMock).toHaveBeenCalled();
    expect(result.totalPauseMs).toBe(3000);
    expect(result.avgPauseMs).toBe(750);
  });

  it("requires a trace-gc log for Node targets", async () => {
    await expect(
      gcAnalysis({ pid: 3, runtime: "js", source: "pid" } as never),
    ).rejects.toThrow(/--trace-gc log/);
  });

  it("reports GC_NOT_APPLICABLE for unsupported runtimes", async () => {
    const result = await gcAnalysis(nativeTarget);
    expect(result.totalGcCount).toBe(0);
    expect(result.findings[0]?.code).toBe("GC_NOT_APPLICABLE");
  });
});

describe("memoryProfile", () => {
  it("maps provider results into the unified shape", async () => {
    vi.mocked(resolveRuntimeProvider).mockReturnValue({
      runtime: "jvm",
      memory: memoryMock.mockResolvedValue({
        tool: "ruby-memory-profiler",
        peakBytes: 5000,
        topAllocs: [
          { location: "a.rb:1", sizeBytes: 3000, count: 10 },
          { location: "b.rb:2", sizeBytes: 2000, count: 5 },
        ],
        timeline: [
          { t: 0, heapBytes: 100 },
          { t: 1, heapBytes: 5000 },
        ],
      }),
    });
    const result = await memoryProfile(jvmTarget, { top: 1 });
    expect(result.tool).toBe("ruby-memory-profiler");
    expect(result.currentBytes).toBe(5000);
    expect(result.peakBytes).toBe(5000);
    // Truncated to the requested top
    expect(result.topAllocs).toEqual([{ location: "a.rb:1", bytes: 3000, count: 10 }]);
    expect(result.timeline).toEqual([
      { t: 0, bytes: 100 },
      { t: 1, bytes: 5000 },
    ]);
  });

  it("falls back to jmap with a critical finding above 90% heap usage", async () => {
    summaryMock.mockResolvedValue({
      heapUsage: { used: 950, committed: 990 },
      heapConfig: { max: 1000 },
    });
    histogramMock.mockResolvedValue({
      rows: [{ className: "java.lang.String", bytes: 500, instances: 50 }],
    });
    const result = await memoryProfile(jvmTarget, { top: 20 });
    expect(result.tool).toBe("jmap");
    expect(result.currentBytes).toBe(950);
    expect(result.findings[0]?.code).toBe("HEAP_USED_HIGH");
    expect(result.findings[0]?.severity).toBe("critical");
    expect(result.topAllocs[0]?.location).toBe("java.lang.String");
  });

  it("skips the heap finding below 90% usage", async () => {
    summaryMock.mockResolvedValue({
      heapUsage: { used: 500, committed: 600 },
      heapConfig: { max: 1000 },
    });
    histogramMock.mockResolvedValue({ rows: [] });
    const result = await memoryProfile(jvmTarget);
    expect(result.findings).toEqual([]);
  });

  it("rejects python targets with tracemalloc guidance", async () => {
    await expect(
      memoryProfile({ pid: 4, runtime: "python", source: "pid" } as never),
    ).rejects.toThrow(PerfError);
    await expect(
      memoryProfile({ pid: 4, runtime: "python", source: "pid" } as never),
    ).rejects.toThrow(/tracemalloc/);
  });

  it("requires a launch command for native targets", async () => {
    await expect(memoryProfile(nativeTarget)).rejects.toThrow(/wraps the program launch/);
  });

  it("analyzes native targets via massif when a command is given", async () => {
    massifMock.mockResolvedValue({
      peakBytes: 42_000_000,
      topAllocs: [{ location: "malloc", sizeBytes: 1000, count: 1 }],
      timeline: [{ t: 0, heapBytes: 1000 }],
    });
    const result = await memoryProfile(nativeTarget, { command: ["./app"] });
    expect(result.tool).toBe("massif");
    expect(result.currentBytes).toBe(42_000_000);
    expect(result.findings[0]?.code).toBe("MEMORY_PEAK");
    expect(result.findings[0]?.severity).toBe("info");
  });

  it("omits the MEMORY_PEAK finding when massif reports no peak", async () => {
    massifMock.mockResolvedValue({
      peakBytes: 0,
      topAllocs: [],
      timeline: [],
    });
    const result = await memoryProfile(nativeTarget, { command: ["./app"] });
    expect(result.findings).toEqual([]);
  });
});
