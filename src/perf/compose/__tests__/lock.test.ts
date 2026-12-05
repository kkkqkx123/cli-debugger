/**
 * Unit tests for lock analysis composition (src/perf/compose/lock.ts)
 *
 * External profilers and thread dumpers are mocked so the tool selection
 * and finding rules are exercised deterministically.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import { PerfError } from "../../errors.js";

const seriesMock = vi.fn();
const helgrindMock = vi.fn();
const drdMock = vi.fn();
const offCpuMock = vi.fn();
const lockMock = vi.fn();

vi.mock("../../analysis/threads.js", () => ({
  ThreadDumper: class {
    series = seriesMock;
  },
}));

vi.mock("../../analysis/native/index.js", () => ({
  NativeProfiler: class {
    helgrind = helgrindMock;
    drd = drdMock;
    offCpu = offCpuMock;
  },
}));

vi.mock("../../profilers/jvm.js", () => ({
  JvmProfiler: class {
    lock = lockMock;
  },
}));

const { lockAnalysis } = await import("../lock.js");

const jvmTarget = { pid: 1, runtime: "jvm", source: "pid" } as never;
const nativeTarget = { pid: 2, runtime: "native", source: "pid" } as never;

beforeEach(() => {
  seriesMock.mockReset();
  helgrindMock.mockReset();
  drdMock.mockReset();
  offCpuMock.mockReset();
  lockMock.mockReset();
});

describe("lockAnalysis jstack branch", () => {
  it("reports deadlocks as critical findings", async () => {
    seriesMock.mockResolvedValue([
      {
        threads: [
          { state: "BLOCKED", name: "a" },
          { state: "BLOCKED", name: "b" },
          { state: "RUNNABLE", name: "c" },
        ],
        deadlocks: [{ thread: "a" }, { thread: "b" }],
      },
    ]);
    const result = await lockAnalysis(jvmTarget, { tool: "jstack", samples: 1 });
    expect(result.profile.tool).toBe("jstack");
    expect(result.profile.deadlocks).toHaveLength(2);
    expect(result.findings[0]?.code).toBe("THREAD_DEADLOCK");
    expect(result.findings[0]?.severity).toBe("critical");
    expect(result.findings[0]?.message).toContain("2 deadlock");
  });

  it("reports hot blocking when more than 20% of threads are blocked", async () => {
    seriesMock.mockResolvedValue([
      {
        threads: [
          { state: "BLOCKED", name: "a" },
          { state: "BLOCKED", name: "b" },
          { state: "RUNNABLE", name: "c" },
        ],
        deadlocks: [],
      },
    ]);
    const result = await lockAnalysis(jvmTarget, { tool: "jstack", samples: 1 });
    expect(result.findings[0]?.code).toBe("THREAD_BLOCKED_HOT");
    expect(result.profile.contentions).toEqual([{ lock: "jstack-blocked", waiters: 2, totalWaitMs: 0 }]);
  });

  it("reports nothing for a healthy dump", async () => {
    seriesMock.mockResolvedValue([
      { threads: [{ state: "RUNNABLE", name: "a" }], deadlocks: [] },
    ]);
    const result = await lockAnalysis(jvmTarget, { tool: "jstack", samples: 1 });
    expect(result.findings).toEqual([]);
    expect(result.profile.contentions).toEqual([]);
  });

  it("selects the jstack branch automatically for JVM targets", async () => {
    seriesMock.mockResolvedValue([{ threads: [], deadlocks: [] }]);
    await lockAnalysis(jvmTarget);
    expect(seriesMock).toHaveBeenCalled();
  });

  it("fails when the series produces no dumps", async () => {
    seriesMock.mockResolvedValue([]);
    await expect(lockAnalysis(jvmTarget, { tool: "jstack" })).rejects.toThrow(PerfError);
    await expect(lockAnalysis(jvmTarget, { tool: "jstack" })).rejects.toThrow(/no dumps/);
  });
});

describe("lockAnalysis async-profiler branch", () => {
  it("flags heavy lock contention above 10 contentions", async () => {
    const contentions = Array.from({ length: 12 }, (_, i) => ({ lock: `l${i}`, waiters: 1, totalWaitMs: 10 }));
    lockMock.mockResolvedValue({ tool: "async-profiler", durationMs: 1000, contentions, deadlocks: [] });
    const result = await lockAnalysis(jvmTarget, { tool: "async-profiler", durationMs: 1000 });
    expect(lockMock).toHaveBeenCalledWith(jvmTarget, { durationMs: 1000 });
    expect(result.findings[0]?.code).toBe("LOCK_CONTENTION");
    expect(result.findings[0]?.message).toContain("12");
  });

  it("stays silent at or below 10 contentions", async () => {
    lockMock.mockResolvedValue({ tool: "async-profiler", durationMs: 1000, contentions: [], deadlocks: [] });
    const result = await lockAnalysis(jvmTarget, { tool: "async-profiler" });
    expect(result.findings).toEqual([]);
  });
});

describe("lockAnalysis helgrind/drd branch", () => {
  it("requires a wrapped command", async () => {
    await expect(lockAnalysis(nativeTarget, { tool: "helgrind" })).rejects.toThrow(PerfError);
    await expect(lockAnalysis(nativeTarget, { tool: "drd" })).rejects.toThrow(/wrapped launch command/);
  });

  it("reports data races and deadlocks from helgrind", async () => {
    helgrindMock.mockResolvedValue({
      tool: "helgrind",
      durationMs: 1000,
      contentions: [],
      deadlocks: [{ thread: "a" }],
      races: [{ stacks: [] }],
    });
    const result = await lockAnalysis(nativeTarget, { tool: "helgrind", command: ["./app"] });
    expect(helgrindMock).toHaveBeenCalledWith(["./app"]);
    expect(result.findings.map((f) => f.code).sort()).toEqual(["LOCK_RACE", "THREAD_DEADLOCK"]);
    expect(result.findings.every((f) => f.severity === "critical")).toBe(true);
  });

  it("runs drd without races cleanly", async () => {
    drdMock.mockResolvedValue({ tool: "drd", durationMs: 1000, contentions: [], deadlocks: [], races: [] });
    const result = await lockAnalysis(nativeTarget, { tool: "drd", command: ["./app"] });
    expect(drdMock).toHaveBeenCalledWith(["./app"]);
    expect(result.findings).toEqual([]);
  });
});

describe("lockAnalysis perf-lock fallback", () => {
  it("maps off-CPU hot spots into lock contentions", async () => {
    offCpuMock.mockResolvedValue({
      tool: "perf-offcpu",
      hotSpots: [
        { symbol: "futex_wait", offCpuMs: 500 },
        { symbol: "pthread_join", offCpuMs: 200 },
      ],
    });
    const result = await lockAnalysis(nativeTarget, { tool: "perf-lock", durationMs: 2000 });
    expect(result.profile.tool).toBe("perf-lock");
    expect(result.profile.contentions).toEqual([
      { lock: "futex_wait", waiters: 1, totalWaitMs: 500 },
      { lock: "pthread_join", waiters: 1, totalWaitMs: 200 },
    ]);
    expect(result.profile.deadlocks).toEqual([]);
  });

  it("wraps native failures in a PerfError with guidance", async () => {
    offCpuMock.mockRejectedValue(new Error("perf not found"));
    await expect(lockAnalysis(nativeTarget)).rejects.toThrow(PerfError);
    await expect(lockAnalysis(nativeTarget)).rejects.toThrow(/perf not found/);
  });
});
