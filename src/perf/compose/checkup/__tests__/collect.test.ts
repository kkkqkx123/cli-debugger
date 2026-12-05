/**
 * Unit tests for checkup collectors (src/perf/compose/checkup/collect.ts)
 *
 * Analyzers, language profilers and the remote runner are mocked so the
 * three-state capability handling and degradation recording are exercised
 * deterministically.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import type { CheckupReport, Degradation, PerfTarget } from "../../../types/index.js";

const heapInspectMock = vi.fn();
const threadDumpMock = vi.fn();
const gcSampleMock = vi.fn();
const gcSampleRemoteMock = vi.fn();
const cpuProfileMock = vi.fn();
const probeIoMock = vi.fn();
const goDetectMock = vi.fn();
const goHeapMock = vi.fn();
const goGoroutineMock = vi.fn();
const goCpuMock = vi.fn();
const pythonDumpMock = vi.fn();
const pythonRecordMock = vi.fn();
const nodeCdpCpuMock = vi.fn();
const nodeCdpHeapMock = vi.fn();
const isJstatdEndpointMock = vi.fn();
const parseJstatdEndpointMock = vi.fn();

vi.mock("../../../analysis/heap.js", () => ({
  HeapAnalyzer: class {
    inspect = heapInspectMock;
  },
}));

vi.mock("../../../analysis/threads.js", () => ({
  ThreadDumper: class {
    dump = threadDumpMock;
  },
}));

vi.mock("../../../analysis/gc.js", () => ({
  GcMonitor: class {
    sample = gcSampleMock;
    sampleRemote = gcSampleRemoteMock;
  },
}));

vi.mock("../../../analysis/cpu.js", () => ({
  CpuProfiler: class {
    profile = cpuProfileMock;
  },
}));

vi.mock("../../../analysis/system.js", () => ({
  SystemProbe: class {
    io = probeIoMock;
  },
}));

vi.mock("../../../profilers/go.js", () => ({
  GoProfiler: class {
    detect = goDetectMock;
    heap = goHeapMock;
    goroutine = goGoroutineMock;
    cpu = goCpuMock;
  },
}));

vi.mock("../../../profilers/python.js", () => ({
  PythonProfiler: class {
    dump = pythonDumpMock;
    record = pythonRecordMock;
  },
}));

vi.mock("../../../profilers/node.js", () => ({
  NodeProfiler: class {
    cdpCpuProfile = nodeCdpCpuMock;
    cdpHeapSnapshot = nodeCdpHeapMock;
  },
}));

vi.mock("../../../runners/remote.js", () => ({
  isJstatdEndpoint: isJstatdEndpointMock,
  parseJstatdEndpoint: parseJstatdEndpointMock,
}));

const { collectFromProvider, collectJvm, collectGo, collectPython, collectNode, collectNative, collectCpu } =
  await import("../collect.js");
const { goCpuAsProfile, pythonCpuAsProfile } = await import("../collect.js");

const jvmTarget = { pid: 1, runtime: "jvm", source: "pid" } as PerfTarget;
const remoteJmxTarget = {
  pid: 2,
  runtime: "jvm",
  source: "pid",
  remote: true,
  jmxEndpoint: "service:jmx:rmi:///jndi/rmi://host:1234/jmxrmi",
} as PerfTarget;

function makeReport(): CheckupReport {
  return {
    target: jvmTarget,
    generatedAt: new Date(),
    sections: {
      process: { pid: 1, runtime: "jvm", threadCount: 10, rssBytes: 0, cpuPercent: 0 },
    },
    findings: [],
    degradations: [],
  };
}

let report: CheckupReport;
let degradations: Degradation[];

const defaultOptions = {};

beforeEach(() => {
  report = makeReport();
  degradations = [];
  heapInspectMock.mockReset();
  threadDumpMock.mockReset();
  gcSampleMock.mockReset();
  gcSampleRemoteMock.mockReset();
  cpuProfileMock.mockReset();
  probeIoMock.mockReset();
  goDetectMock.mockReset();
  goHeapMock.mockReset();
  goGoroutineMock.mockReset();
  goCpuMock.mockReset();
  pythonDumpMock.mockReset();
  pythonRecordMock.mockReset();
  nodeCdpCpuMock.mockReset();
  nodeCdpHeapMock.mockReset();
  isJstatdEndpointMock.mockReset();
  parseJstatdEndpointMock.mockReset();
});

describe("collectFromProvider", () => {
  it("records all four sections when the provider supplies them", async () => {
    const cpu = { tool: "perf", durationMs: 5000, sampleCount: 1, foldedStacks: [], hotSpots: [] };
    const memory = { heapUsage: { used: 1, max: 2 } };
    const gc = { pausePercent: 1 };
    const threads = { threads: [], deadlocks: [] };
    const provider = {
      runtime: "jvm" as const,
      cpu: vi.fn().mockResolvedValue(cpu),
      memory: vi.fn().mockResolvedValue(memory),
      gc: vi.fn().mockResolvedValue(gc),
      threads: vi.fn().mockResolvedValue(threads),
    };
    await collectFromProvider(report, degradations, jvmTarget, defaultOptions, {}, provider as never);
    expect(report.sections.cpu).toBe(cpu);
    expect(report.sections.memory).toBe(memory);
    expect(report.sections.gc).toBe(gc);
    expect(report.sections.threads).toBe(threads);
    expect(degradations).toEqual([]);
    expect(provider.cpu).toHaveBeenCalledWith(jvmTarget, { durationMs: 5000 }, { config: {} });
    expect(provider.memory).toHaveBeenCalledWith(jvmTarget, { top: 20 }, { config: {} });
    expect(provider.gc).toHaveBeenCalledWith(
      jvmTarget,
      { durationMs: 5000, intervalMs: 1000 },
      { config: {} },
    );
  });

  it("degrades cpu when the provider does not support it", async () => {
    const provider = { runtime: "rust" as const };
    await collectFromProvider(report, degradations, jvmTarget, defaultOptions, {}, provider as never);
    expect(degradations.map((entry) => entry.capability)).toEqual(
      expect.arrayContaining(["cpu", "memory", "gc", "threads"]),
    );
    expect(degradations.find((entry) => entry.capability === "cpu")?.reason).toBe(
      "CPU profiling is not supported for jvm",
    );
  });

  it("skips cpu degradation when includeCpuProfile is false", async () => {
    const provider = { runtime: "rust" as const };
    await collectFromProvider(
      report,
      degradations,
      jvmTarget,
      { includeCpuProfile: false },
      {},
      provider as never,
    );
    expect(degradations.map((entry) => entry.capability)).not.toContain("cpu");
  });

  it("degrades cpu when the provider returns null", async () => {
    const provider = {
      runtime: "native" as const,
      cpu: vi.fn().mockResolvedValue(null),
      memory: vi.fn().mockResolvedValue(null),
      gc: vi.fn().mockResolvedValue(null),
      threads: vi.fn().mockResolvedValue(null),
    };
    await collectFromProvider(report, degradations, jvmTarget, defaultOptions, {}, provider as never);
    expect(degradations.find((entry) => entry.capability === "cpu")?.reason).toBe(
      "CPU profiling is unavailable for jvm",
    );
    expect(degradations.find((entry) => entry.capability === "memory")?.suggestion).toBe(
      "Pass --command to profile a launched program.",
    );
    expect(degradations.find((entry) => entry.capability === "threads")?.reason).toBe(
      "Thread dumps are unavailable for jvm",
    );
    expect(report.sections.cpu).toBeUndefined();
    expect(report.sections.gc).toBeUndefined();
  });

  it("degrades per capability when provider calls throw", async () => {
    const provider = {
      runtime: "jvm" as const,
      cpu: vi.fn().mockRejectedValue(new Error("no profiler")),
      memory: vi.fn().mockRejectedValue(new Error("no heap tool")),
      gc: vi.fn().mockRejectedValue(new Error("jstat failed")),
      threads: vi.fn().mockRejectedValue(new Error("ptrace denied")),
    };
    await collectFromProvider(report, degradations, jvmTarget, defaultOptions, {}, provider as never);
    expect(degradations.find((entry) => entry.capability === "cpu")?.reason).toBe("no profiler");
    expect(degradations.find((entry) => entry.capability === "cpu")?.suggestion).toBe(
      "Enable the jvm profiler or pass an explicit endpoint.",
    );
    expect(degradations.find((entry) => entry.capability === "memory")?.reason).toBe("no heap tool");
    expect(degradations.find((entry) => entry.capability === "gc")?.reason).toBe("jstat failed");
    expect(degradations.find((entry) => entry.capability === "threads")?.suggestion).toBe(
      "Verify ptrace permissions for the jvm sampler.",
    );
  });

  it("degrades gc when the provider has no gc capability", async () => {
    const provider = { runtime: "rust" as const };
    await collectFromProvider(report, degradations, jvmTarget, defaultOptions, {}, provider as never);
    expect(degradations.find((entry) => entry.capability === "gc")?.reason).toBe(
      "GC analysis does not apply to runtime jvm",
    );
  });
});

describe("collectJvm", () => {
  it("collects heap, threads and gc sections locally", async () => {
    const histogram = { totalBytes: 100 };
    const dump = { threads: [], deadlocks: [] };
    const gcStats = { pausePercent: 2 };
    heapInspectMock.mockResolvedValue({ histogram });
    threadDumpMock.mockResolvedValue(dump);
    gcSampleMock.mockResolvedValue(gcStats);
    cpuProfileMock.mockResolvedValue({
      tool: "perf",
      durationMs: 5000,
      sampleCount: 0,
      foldedStacks: [],
      hotSpots: [],
    });
    await collectJvm(report, degradations, jvmTarget, defaultOptions, {});
    expect(report.sections.memory).toBe(histogram);
    expect(report.sections.threads).toBe(dump);
    expect(report.sections.gc).toBe(gcStats);
    expect(degradations).toEqual([]);
    expect(gcSampleMock).toHaveBeenCalledWith(jvmTarget, {
      intervalMs: 1000,
      durationMs: 5000,
    });
    expect(cpuProfileMock).toHaveBeenCalled();
  });

  it("uses sampleRemote for jstatd endpoints", async () => {
    const remoteStats = { pausePercent: 5 };
    heapInspectMock.mockResolvedValue({ histogram: {} });
    threadDumpMock.mockResolvedValue({ threads: [], deadlocks: [] });
    isJstatdEndpointMock.mockReturnValue(true);
    parseJstatdEndpointMock.mockReturnValue({ host: "host", port: 1234, vmid: "99" });
    gcSampleRemoteMock.mockResolvedValue(remoteStats);
    await collectJvm(report, degradations, remoteJmxTarget, defaultOptions, {});
    expect(gcSampleRemoteMock).toHaveBeenCalledWith(
      { host: "host", port: 1234, vmid: "99" },
      { intervalMs: 1000, durationMs: 5000 },
    );
    expect(report.sections.gc).toBe(remoteStats);
    expect(gcSampleMock).not.toHaveBeenCalled();
  });

  it("degrades gc for remote JMX targets without a jstatd endpoint", async () => {
    heapInspectMock.mockResolvedValue({ histogram: {} });
    threadDumpMock.mockResolvedValue({ threads: [], deadlocks: [] });
    isJstatdEndpointMock.mockReturnValue(false);
    await collectJvm(report, degradations, remoteJmxTarget, defaultOptions, {});
    expect(degradations.find((entry) => entry.capability === "gc")?.reason).toBe(
      "Remote JMX targets need a jstatd endpoint for GC sampling",
    );
    expect(degradations.find((entry) => entry.capability === "gc")?.suggestion).toBe(
      "Verify jstat can attach to the target.",
    );
  });

  it("degrades sections independently when analyzers fail", async () => {
    heapInspectMock.mockRejectedValue(new Error("attach refused"));
    threadDumpMock.mockRejectedValue(new Error("jstack exit 1"));
    gcSampleMock.mockRejectedValue(new Error("jstat exit 1"));
    await collectJvm(
      report,
      degradations,
      jvmTarget,
      { includeCpuProfile: false },
      {},
    );
    expect(degradations.find((entry) => entry.capability === "memory")?.reason).toBe(
      "attach refused",
    );
    expect(degradations.find((entry) => entry.capability === "threads")?.reason).toBe(
      "jstack exit 1",
    );
    expect(degradations.find((entry) => entry.capability === "gc")?.reason).toBe("jstat exit 1");
    expect(cpuProfileMock).not.toHaveBeenCalled();
  });
});

describe("collectGo", () => {
  it("collects heap, goroutine and cpu sections when pprof is enabled", async () => {
    goDetectMock.mockResolvedValue({ enabled: true, endpoint: "http://127.0.0.1:6060" });
    goHeapMock.mockResolvedValue({ totalBytes: 10 });
    goGoroutineMock.mockResolvedValue({ goroutines: [] });
    goCpuMock.mockResolvedValue({
      durationMs: 5000,
      foldedStacks: ["main 1"],
      hotSpots: [{ function: "main.main", flatPercent: 50 }],
    });
    await collectGo(report, degradations, jvmTarget, defaultOptions, {});
    expect(degradations).toEqual([]);
    expect(report.sections.cpu).toMatchObject({
      tool: "go-pprof",
      sampleCount: 1,
      hotSpots: [{ symbol: "main.main", percentage: 50 }],
    });
  });

  it("degrades pprof and stops early when the endpoint is disabled", async () => {
    goDetectMock.mockResolvedValue({ enabled: false, endpoint: "http://127.0.0.1:6060" });
    await collectGo(report, degradations, jvmTarget, defaultOptions, {});
    expect(degradations).toEqual([
      {
        capability: "pprof",
        reason: "pprof endpoint is not reachable at http://127.0.0.1:6060",
        suggestion: "Enable net/http/pprof in the target program.",
      },
    ]);
    expect(goHeapMock).not.toHaveBeenCalled();
  });

  it("degrades pprof when detection throws", async () => {
    goDetectMock.mockRejectedValue(new Error("connection refused"));
    await collectGo(report, degradations, jvmTarget, defaultOptions, {});
    expect(degradations[0]).toMatchObject({
      capability: "pprof",
      reason: "connection refused",
      suggestion: "Enable net/http/pprof in the target program.",
    });
    expect(goHeapMock).not.toHaveBeenCalled();
  });

  it("degrades heap, threads and cpu independently on failure", async () => {
    goDetectMock.mockResolvedValue({ enabled: true, endpoint: "http://127.0.0.1:6060" });
    goHeapMock.mockRejectedValue(new Error("pprof heap 500"));
    goGoroutineMock.mockRejectedValue(new Error("pprof goroutine 500"));
    goCpuMock.mockRejectedValue(new Error("pprof cpu 500"));
    await collectGo(report, degradations, jvmTarget, defaultOptions, {});
    expect(degradations.map((entry) => entry.capability)).toEqual(["memory", "threads", "cpu"]);
  });
});

describe("goCpuAsProfile / pythonCpuAsProfile", () => {
  it("maps go cpu results into a CpuProfile", async () => {
    const cpu = {
      cpu: vi.fn().mockResolvedValue({
        durationMs: 4000,
        foldedStacks: ["main 1"],
        hotSpots: [{ function: "runtime.main", flatPercent: 25 }],
      }),
    };
    const result = await goCpuAsProfile(cpu as never, jvmTarget, { cpuDurationMs: 4000 });
    expect(cpu.cpu).toHaveBeenCalledWith(jvmTarget, { durationMs: 4000 });
    expect(result).toEqual({
      tool: "go-pprof",
      durationMs: 4000,
      sampleCount: 1,
      foldedStacks: ["main 1"],
      hotSpots: [{ symbol: "runtime.main", percentage: 25 }],
    });
  });

  it("maps python record results into a CpuProfile", async () => {
    const python = {
      record: vi.fn().mockResolvedValue({
        durationMs: 2000,
        foldedStacks: ["app 1"],
        hotSpots: [{ function: "app.run", percentage: 80 }],
      }),
    };
    const result = await pythonCpuAsProfile(python as never, jvmTarget, 2000);
    expect(python.record).toHaveBeenCalledWith(jvmTarget, { durationMs: 2000 });
    expect(result).toEqual({
      tool: "py-spy",
      durationMs: 2000,
      sampleCount: 1,
      foldedStacks: ["app 1"],
      hotSpots: [{ symbol: "app.run", percentage: 80 }],
    });
  });
});

describe("collectPython", () => {
  it("collects thread dumps and cpu profiles", async () => {
    pythonDumpMock.mockResolvedValue([{ name: "MainThread", threadId: 1, frames: [] }]);
    pythonRecordMock.mockResolvedValue({
      durationMs: 5000,
      foldedStacks: [],
      hotSpots: [],
    });
    await collectPython(report, degradations, jvmTarget, defaultOptions, {});
    expect(report.sections.threads).toEqual([{ name: "MainThread", threadId: 1, frames: [] }]);
    expect(report.sections.cpu).toMatchObject({ tool: "py-spy" });
    expect(degradations).toEqual([]);
  });

  it("degrades threads and cpu independently on failure", async () => {
    pythonDumpMock.mockRejectedValue(new Error("py-spy not found"));
    pythonRecordMock.mockRejectedValue(new Error("py-spy record failed"));
    await collectPython(report, degradations, jvmTarget, defaultOptions, {});
    expect(degradations.find((entry) => entry.capability === "threads")?.suggestion).toContain(
      "Install py-spy",
    );
    expect(degradations.find((entry) => entry.capability === "cpu")?.reason).toBe(
      "py-spy record failed",
    );
  });
});

describe("collectNode", () => {
  it("collects cpu and memory via CDP", async () => {
    const cpu = { tool: "cdp", durationMs: 5000, sampleCount: 0, foldedStacks: [], hotSpots: [] };
    const histogram = { totalBytes: 42 };
    nodeCdpCpuMock.mockResolvedValue(cpu);
    nodeCdpHeapMock.mockResolvedValue(histogram);
    await collectNode(report, degradations, jvmTarget, defaultOptions, {});
    expect(report.sections.cpu).toBe(cpu);
    expect(report.sections.memory).toBe(histogram);
    expect(degradations).toEqual([]);
  });

  it("degrades cpu with an inspect hint when CDP sampling fails", async () => {
    nodeCdpCpuMock.mockRejectedValue(new Error("ECONNREFUSED"));
    await collectNode(report, degradations, jvmTarget, defaultOptions, {});
    expect(degradations).toEqual([
      {
        capability: "cpu",
        reason: "ECONNREFUSED",
        suggestion: "Launch node with --inspect to expose the CDP endpoint.",
      },
    ]);
  });

  it("degrades memory when heap snapshot fails", async () => {
    nodeCdpCpuMock.mockResolvedValue({
      tool: "cdp",
      durationMs: 1,
      sampleCount: 0,
      foldedStacks: [],
      hotSpots: [],
    });
    nodeCdpHeapMock.mockRejectedValue(new Error("snapshot failed"));
    await collectNode(report, degradations, jvmTarget, defaultOptions, {});
    expect(degradations.map((entry) => entry.capability)).toEqual(["memory"]);
  });
});

describe("collectNative", () => {
  it("records fixed degradations and probes cpu plus io", async () => {
    cpuProfileMock.mockResolvedValue({
      tool: "perf",
      durationMs: 5000,
      sampleCount: 0,
      foldedStacks: [],
      hotSpots: [],
    });
    probeIoMock.mockResolvedValue({ durationMs: 2000, readBytes: 0, writeBytes: 0, syscallBreakdown: [] });
    await collectNative(report, degradations, jvmTarget, defaultOptions, {});
    expect(degradations.map((entry) => entry.capability)).toEqual(["threads", "memory", "gc"]);
    expect(report.sections.io).toEqual({
      durationMs: 2000,
      readBytes: 0,
      writeBytes: 0,
      syscallBreakdown: [],
    });
    expect(probeIoMock).toHaveBeenCalledWith(jvmTarget, { durationMs: 2000, includeSyscalls: false });
    expect(cpuProfileMock).toHaveBeenCalled();
  });

  it("degrades io and cpu when probes fail", async () => {
    cpuProfileMock.mockRejectedValue(new Error("perf unavailable"));
    probeIoMock.mockRejectedValue(new Error("proc missing"));
    await collectNative(report, degradations, jvmTarget, defaultOptions, {});
    expect(degradations.map((entry) => entry.capability)).toEqual([
      "threads",
      "memory",
      "gc",
      "cpu",
      "io",
    ]);
    expect(degradations.find((entry) => entry.capability === "cpu")?.suggestion).toContain(
      "CAP_PERFMON",
    );
  });
});

describe("collectCpu", () => {
  it("returns immediately when includeCpuProfile is false", async () => {
    await collectCpu(report, degradations, jvmTarget, { includeCpuProfile: false }, {});
    expect(cpuProfileMock).not.toHaveBeenCalled();
    expect(report.sections.cpu).toBeUndefined();
  });

  it("collects a native cpu profile", async () => {
    const cpu = { tool: "perf", durationMs: 5000, sampleCount: 0, foldedStacks: [], hotSpots: [] };
    cpuProfileMock.mockResolvedValue(cpu);
    await collectCpu(report, degradations, jvmTarget, { cpuDurationMs: 5000 }, {});
    expect(cpuProfileMock).toHaveBeenCalledWith(jvmTarget, { durationMs: 5000 });
    expect(report.sections.cpu).toBe(cpu);
  });

  it("degrades with a perfmon hint when sampling fails", async () => {
    cpuProfileMock.mockRejectedValue(new Error("paranoid=3"));
    await collectCpu(report, degradations, jvmTarget, defaultOptions, {});
    expect(degradations).toEqual([
      {
        capability: "cpu",
        reason: "paranoid=3",
        suggestion:
          "Check CAP_PERFMON and kernel.perf_event_paranoid; language profilers remain available.",
      },
    ]);
  });
});
