/**
 * Unit tests for CPU profile composition (src/perf/compose/cpu-profile.ts)
 *
 * Runtime providers, language profilers and the native symbolization
 * pipeline are mocked so the dispatch chain and fallbacks are exercised
 * deterministically.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

const resolveRuntimeProviderMock = vi.fn();
const jvmAsyncCpuMock = vi.fn();
const goCpuMock = vi.fn();
const pythonRecordMock = vi.fn();
const nodeCdpCpuMock = vi.fn();
const cpuProfilerProfileMock = vi.fn();
const symbolizeMock = vi.fn();

vi.mock("../../runtime/index.js", () => ({
  resolveRuntimeProvider: resolveRuntimeProviderMock,
}));

vi.mock("../../profilers/jvm.js", () => ({
  JvmProfiler: class {
    asyncCpu = jvmAsyncCpuMock;
  },
}));

vi.mock("../../profilers/go.js", () => ({
  GoProfiler: class {
    cpu = goCpuMock;
  },
}));

vi.mock("../../profilers/python.js", () => ({
  PythonProfiler: class {
    record = pythonRecordMock;
  },
}));

vi.mock("../../profilers/node.js", () => ({
  NodeProfiler: class {
    cdpCpuProfile = nodeCdpCpuMock;
  },
}));

vi.mock("../../analysis/cpu.js", () => ({
  CpuProfiler: class {
    profile = cpuProfilerProfileMock;
  },
}));

vi.mock("../../analysis/native/index.js", () => ({
  NativeProfiler: class {
    symbolizeProfile = symbolizeMock;
  },
}));

const { cpuProfile } = await import("../cpu-profile.js");

function profile(
  tool: "perf" | "async-profiler" | "py-spy" | "go-pprof" | "cdp",
  hotSpots: Array<{ symbol: string; percentage: number }>,
) {
  return {
    tool,
    durationMs: 8000,
    sampleCount: hotSpots.length,
    foldedStacks: hotSpots.map((entry) => `${entry.symbol} 1`),
    hotSpots,
  };
}

const jvmTarget = { pid: 1, runtime: "jvm", source: "pid" } as never;
const goTarget = { pid: 2, runtime: "go", source: "pid" } as never;
const pythonTarget = { pid: 3, runtime: "python", source: "pid" } as never;
const jsTarget = { pid: 4, runtime: "js", source: "pid" } as never;
const nativeTarget = { pid: 5, runtime: "native", source: "pid" } as never;

beforeEach(() => {
  resolveRuntimeProviderMock.mockReset();
  resolveRuntimeProviderMock.mockReturnValue(undefined);
  jvmAsyncCpuMock.mockReset();
  goCpuMock.mockReset();
  pythonRecordMock.mockReset();
  nodeCdpCpuMock.mockReset();
  cpuProfilerProfileMock.mockReset();
  symbolizeMock.mockReset();
});

describe("cpuProfile runtime provider path", () => {
  it("uses the runtime provider profile when available", async () => {
    const provided = profile("perf", [
      { symbol: "a", percentage: 10 },
      { symbol: "b", percentage: 30 },
    ]);
    resolveRuntimeProviderMock.mockReturnValue({
      runtime: "native",
      cpu: vi.fn().mockResolvedValue(provided),
    });
    const result = await cpuProfile(nativeTarget, { durationMs: 4000 });
    expect(result.profile).toBe(provided);
    expect(result.hotSpots).toEqual([
      { symbol: "b", percentage: 30 },
      { symbol: "a", percentage: 10 },
    ]);
  });

  it("caps hot spots at ten entries sorted by percentage", async () => {
    const hotSpots = Array.from({ length: 15 }, (_, index) => ({
      symbol: `f${index}`,
      percentage: index + 1,
    }));
    resolveRuntimeProviderMock.mockReturnValue({
      runtime: "native",
      cpu: vi.fn().mockResolvedValue(profile("perf", hotSpots)),
    });
    const result = await cpuProfile(nativeTarget);
    expect(result.hotSpots).toHaveLength(10);
    expect(result.hotSpots[0]?.symbol).toBe("f14");
    expect(result.hotSpots[9]?.symbol).toBe("f5");
  });

  it("falls through to runtime dispatch when the provider returns null", async () => {
    resolveRuntimeProviderMock.mockReturnValue({
      runtime: "native",
      cpu: vi.fn().mockResolvedValue(null),
    });
    cpuProfilerProfileMock.mockResolvedValue(profile("perf", [{ symbol: "n", percentage: 5 }]));
    const result = await cpuProfile(nativeTarget);
    expect(result.profile.tool).toBe("perf");
    expect(cpuProfilerProfileMock).toHaveBeenCalled();
  });

  it("forwards output options to the provider and reports the report file", async () => {
    const providerCpu = vi.fn().mockResolvedValue(profile("perf", []));
    resolveRuntimeProviderMock.mockReturnValue({ runtime: "native", cpu: providerCpu });
    const result = await cpuProfile(nativeTarget, {
      durationMs: 2000,
      frequency: 199,
      outputDir: "/tmp/out",
      outputFile: "/tmp/report.md",
    });
    expect(providerCpu).toHaveBeenCalledWith(
      nativeTarget,
      { durationMs: 2000, frequency: 199, outputDir: "/tmp/out", outputFile: "/tmp/report.md" },
      { config: {} },
    );
    expect(result.reportFile).toBe("/tmp/report.md");
  });
});

describe("cpuProfile runtime fallback chain", () => {
  it("dispatches to JvmProfiler.asyncCpu for jvm targets", async () => {
    jvmAsyncCpuMock.mockResolvedValue(profile("async-profiler", [{ symbol: "j", percentage: 9 }]));
    const result = await cpuProfile(jvmTarget, { durationMs: 3000 });
    expect(jvmAsyncCpuMock).toHaveBeenCalledWith(jvmTarget, { durationMs: 3000 });
    expect(result.profile.tool).toBe("async-profiler");
  });

  it("remaps go hot spots from function/flatPercent to symbol/percentage", async () => {
    goCpuMock.mockResolvedValue({
      tool: "go-pprof",
      durationMs: 8000,
      foldedStacks: ["main 1"],
      hotSpots: [{ function: "main.main", flatPercent: 42 }],
    });
    const result = await cpuProfile(goTarget);
    expect(result.profile.tool).toBe("go-pprof");
    expect(result.profile.sampleCount).toBe(1);
    expect(result.hotSpots).toEqual([{ symbol: "main.main", percentage: 42 }]);
  });

  it("remaps python hot spots from function/percentage", async () => {
    pythonRecordMock.mockResolvedValue({
      durationMs: 8000,
      foldedStacks: ["app 1"],
      hotSpots: [{ function: "app.run", percentage: 33 }],
    });
    const result = await cpuProfile(pythonTarget);
    expect(result.profile.tool).toBe("py-spy");
    expect(result.profile.sampleCount).toBe(1);
    expect(result.hotSpots).toEqual([{ symbol: "app.run", percentage: 33 }]);
  });

  it("dispatches to NodeProfiler.cdpCpuProfile for js targets", async () => {
    nodeCdpCpuMock.mockResolvedValue(profile("cdp", [{ symbol: "n", percentage: 8 }]));
    const result = await cpuProfile(jsTarget, { durationMs: 1000 });
    expect(nodeCdpCpuMock).toHaveBeenCalledWith(jsTarget, { durationMs: 1000 });
    expect(result.profile.tool).toBe("cdp");
  });

  it("falls back to the native CpuProfiler with default frequency", async () => {
    cpuProfilerProfileMock.mockResolvedValue(profile("perf", []));
    await cpuProfile(nativeTarget);
    expect(cpuProfilerProfileMock).toHaveBeenCalledWith(nativeTarget, {
      durationMs: 8000,
      frequency: 99,
      outputDir: ".",
    });
  });

  it("honours explicit frequency and outputDir for the native fallback", async () => {
    cpuProfilerProfileMock.mockResolvedValue(profile("perf", []));
    await cpuProfile(nativeTarget, { frequency: 50, outputDir: "/tmp/prof" });
    expect(cpuProfilerProfileMock).toHaveBeenCalledWith(nativeTarget, {
      durationMs: 8000,
      frequency: 50,
      outputDir: "/tmp/prof",
    });
  });
});

describe("cpuProfile symbolization", () => {
  it("returns the base result untouched when symbolize is not requested", async () => {
    resolveRuntimeProviderMock.mockReturnValue({
      runtime: "native",
      cpu: vi.fn().mockResolvedValue(profile("perf", [{ symbol: "a", percentage: 5 }])),
    });
    const result = await cpuProfile(nativeTarget);
    expect(symbolizeMock).not.toHaveBeenCalled();
    expect(result.symbolization).toBeUndefined();
  });

  it("attaches the symbolization summary on success", async () => {
    const symbolized = profile("perf", [{ symbol: "resolved::main", percentage: 90 }]);
    symbolizeMock.mockResolvedValue({
      profile: symbolized,
      symbolization: {
        enabled: true,
        unknownBefore: 0.5,
        unknownAfter: 0.1,
        improvement: 0.4,
        resolvedCount: 9,
        unresolvedCount: 1,
        totalAddresses: 10,
        sourcesUsed: ["local:addr2line"],
        missingBinaries: [],
        degradations: [],
        jitFrames: 0,
      },
    });
    resolveRuntimeProviderMock.mockReturnValue({
      runtime: "native",
      cpu: vi.fn().mockResolvedValue(profile("perf", [{ symbol: "0x400", percentage: 90 }])),
    });
    const result = await cpuProfile(nativeTarget, { symbolize: true });
    expect(result.profile).toBe(symbolized);
    expect(result.symbolization?.resolvedCount).toBe(9);
    expect(result.hotSpots).toEqual([{ symbol: "resolved::main", percentage: 90 }]);
  });

  it("degrades to a summary with suggestions when symbolization fails", async () => {
    symbolizeMock.mockRejectedValue(new Error("addr2line missing"));
    cpuProfilerProfileMock.mockResolvedValue(profile("perf", [{ symbol: "0x400", percentage: 90 }]));
    const result = await cpuProfile(nativeTarget, { symbolize: true });
    expect(result.profile).toMatchObject({ tool: "perf", sampleCount: 1 });
    expect(result.symbolization?.enabled).toBe(true);
    expect(result.symbolization?.resolvedCount).toBe(0);
    expect(result.symbolization?.degradations).toEqual(["addr2line missing"]);
    expect(result.symbolization?.suggestions).toContain(
      "Rebuild with -g or configure debuginfod for system-library frames.",
    );
  });

  it("passes symbol options through to the native profiler", async () => {
    symbolizeMock.mockResolvedValue({
      profile: profile("perf", []),
      symbolization: {
        enabled: true,
        unknownBefore: 0,
        unknownAfter: 0,
        improvement: 0,
        resolvedCount: 0,
        unresolvedCount: 0,
        totalAddresses: 0,
        sourcesUsed: [],
        missingBinaries: [],
        degradations: [],
        jitFrames: 0,
      },
    });
    cpuProfilerProfileMock.mockResolvedValue(profile("perf", []));
    await cpuProfile(nativeTarget, {
      symbolize: true,
      symbolBinary: "/usr/bin/app",
      debuginfodUrl: "https://debug.example.com",
      symbolTimeout: 5000,
    });
    expect(symbolizeMock).toHaveBeenCalledWith(
      expect.anything(),
      nativeTarget,
      expect.objectContaining({
        binary: "/usr/bin/app",
        debuginfodUrl: "https://debug.example.com",
        timeout: 5000,
      }),
    );
  });
});
