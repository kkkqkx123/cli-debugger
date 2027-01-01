/**
 * Unit tests for hang analysis composition (src/perf/compose/hang.ts)
 *
 * Thread dumpers and the off-CPU wall profiler are mocked so the
 * classification rules are exercised deterministically.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import { PerfError, PerfErrorCode } from "../../errors.js";

const seriesMock = vi.fn();
const goroutineMock = vi.fn();
const pythonDumpMock = vi.fn();
const wallMock = vi.fn();

vi.mock("../../analysis/threads.js", () => ({
  ThreadDumper: class {
    series = seriesMock;
  },
}));

vi.mock("../../profilers/go.js", () => ({
  GoProfiler: class {
    goroutine = goroutineMock;
  },
}));

vi.mock("../../profilers/python.js", () => ({
  PythonProfiler: class {
    dump = pythonDumpMock;
  },
}));

vi.mock("../../profilers/jvm.js", () => ({
  JvmProfiler: class {
    wall = wallMock;
  },
}));

const euStackMock = vi.fn();
const pstackMock = vi.fn();
vi.mock("../../analysis/native/index.js", () => ({
  NativeProfiler: class {
    euStack = euStackMock;
    pstack = pstackMock;
  },
}));

const { hangAnalysis } = await import("../hang.js");

const jvmTarget = { pid: 1, runtime: "jvm", source: "pid" } as never;
const goTarget = { pid: 2, runtime: "go", source: "pid" } as never;
const pythonTarget = { pid: 3, runtime: "python", source: "pid" } as never;
const rustTarget = { pid: 4, runtime: "rust", source: "pid" } as never;
const nativeTarget = { pid: 5, runtime: "native", source: "pid" } as never;

function nativeDump(top: string) {
  return {
    timestamp: new Date(),
    threads: [
      { name: "main", id: "1", state: "RUNNABLE" as const, native: true, frames: [{ line: top }] },
    ],
    deadlocks: [],
  };
}

function thread(
  id: string,
  state: "RUNNABLE" | "WAITING" | "TIMED_WAITING" | "BLOCKED" | "UNKNOWN",
  top = "top.frame",
) {
  return { name: `t-${id}`, id, state, native: false, frames: [{ line: top }] };
}

beforeEach(() => {
  seriesMock.mockReset();
  goroutineMock.mockReset();
  pythonDumpMock.mockReset();
  wallMock.mockReset();
  euStackMock.mockReset();
  pstackMock.mockReset();
});

describe("hangAnalysis classification", () => {
  it("returns unknown with zero confidence for empty dumps", async () => {
    seriesMock.mockResolvedValue([]);
    const result = await hangAnalysis(jvmTarget, { samples: 1, intervalMs: 0 });
    expect(result.verdict).toEqual({ kind: "unknown", confidence: 0 });
    expect(result.findings).toEqual([]);
    expect(seriesMock).toHaveBeenCalledWith(jvmTarget, { count: 1, intervalMs: 0 });
  });

  it("reports deadlock as critical when the latest dump has deadlocks", async () => {
    const dump = {
      timestamp: new Date(),
      threads: [thread("1", "BLOCKED")],
      deadlocks: [["1", "2"]],
    };
    seriesMock.mockResolvedValue([dump, dump]);
    const result = await hangAnalysis(jvmTarget, { samples: 2, intervalMs: 0 });
    expect(result.verdict).toEqual({ kind: "deadlock", confidence: 0.95 });
    expect(result.findings).toEqual([
      { severity: "critical", code: "THREAD_DEADLOCK", message: "Deadlock detected in thread dumps" },
    ]);
  });

  it("classifies stable BLOCKED threads across samples", async () => {
    const dump = {
      timestamp: new Date(),
      threads: [thread("7", "BLOCKED", "lock.wait()"), thread("8", "RUNNABLE")],
      deadlocks: [],
    };
    seriesMock.mockResolvedValue([dump, dump]);
    const result = await hangAnalysis(jvmTarget, { samples: 2, intervalMs: 0 });
    expect(result.verdict).toEqual({ kind: "blocked", confidence: 0.8 });
    expect(result.blockedThreads.map((entry) => entry.id)).toEqual(["7"]);
    expect(result.spinningThreads.map((entry) => entry.id)).toEqual(["8"]);
    expect(result.findings).toEqual([
      { severity: "warning", code: "THREAD_BLOCKED_HOT", message: "1 thread(s) stuck BLOCKED" },
    ]);
  });

  it("classifies stable RUNNABLE threads as spinning", async () => {
    const dump = {
      timestamp: new Date(),
      threads: [thread("9", "RUNNABLE", "busy.loop()")],
      deadlocks: [],
    };
    seriesMock.mockResolvedValue([dump, dump]);
    const result = await hangAnalysis(jvmTarget, { samples: 2, intervalMs: 0 });
    expect(result.verdict).toEqual({ kind: "spinning", confidence: 0.7 });
    expect(result.spinningThreads.map((entry) => entry.id)).toEqual(["9"]);
    expect(result.findings).toEqual([
      { severity: "warning", code: "CPU_SPINNING", message: "1 thread(s) spinning on CPU" },
    ]);
  });

  it("reclassifies JVM spinning as blocked when off-CPU time is observed", async () => {
    const dump = {
      timestamp: new Date(),
      threads: [thread("9", "RUNNABLE", "busy.loop()")],
      deadlocks: [],
    };
    seriesMock.mockResolvedValue([dump, dump]);
    wallMock.mockResolvedValue({ totalOffCpuMs: 1200 });
    const result = await hangAnalysis(jvmTarget, { samples: 2, intervalMs: 0 });
    expect(result.verdict).toEqual({ kind: "blocked", confidence: 0.7 });
    expect(wallMock).toHaveBeenCalledWith(jvmTarget, { durationMs: 2000 });
  });

  it("keeps spinning when the off-CPU probe reports nothing", async () => {
    const dump = {
      timestamp: new Date(),
      threads: [thread("9", "RUNNABLE", "busy.loop()")],
      deadlocks: [],
    };
    seriesMock.mockResolvedValue([dump, dump]);
    wallMock.mockResolvedValue({ totalOffCpuMs: 0 });
    const result = await hangAnalysis(jvmTarget, { samples: 2, intervalMs: 0 });
    expect(result.verdict.kind).toBe("spinning");
  });

  it("swallows off-CPU probe failures for JVM targets", async () => {
    const dump = {
      timestamp: new Date(),
      threads: [thread("9", "RUNNABLE", "busy.loop()")],
      deadlocks: [],
    };
    seriesMock.mockResolvedValue([dump, dump]);
    wallMock.mockRejectedValue(new Error("perf unavailable"));
    const result = await hangAnalysis(jvmTarget, { samples: 2, intervalMs: 0 });
    expect(result.verdict.kind).toBe("spinning");
  });

  it("classifies waiting when more than half the threads are WAITING", async () => {
    const dump = {
      timestamp: new Date(),
      threads: [
        thread("1", "WAITING", "park()"),
        thread("2", "TIMED_WAITING", "sleep()"),
        thread("3", "UNKNOWN"),
      ],
      deadlocks: [],
    };
    seriesMock.mockResolvedValue([dump]);
    const result = await hangAnalysis(jvmTarget, { samples: 1, intervalMs: 0 });
    expect(result.verdict).toEqual({ kind: "waiting", confidence: 0.6 });
    expect(result.blockedThreads).toEqual([]);
    expect(result.spinningThreads).toEqual([]);
  });

  it("returns unknown when threads change stacks between samples", async () => {
    const first = {
      timestamp: new Date(),
      threads: [thread("1", "RUNNABLE", "a()")],
      deadlocks: [],
    };
    const second = {
      timestamp: new Date(),
      threads: [thread("1", "RUNNABLE", "b()")],
      deadlocks: [],
    };
    seriesMock.mockResolvedValue([first, second]);
    const result = await hangAnalysis(jvmTarget, { samples: 2, intervalMs: 0 });
    expect(result.verdict).toEqual({ kind: "unknown", confidence: 0.3 });
  });

  it("uses the configured cpuProbeMs for the off-CPU probe", async () => {
    const dump = {
      timestamp: new Date(),
      threads: [thread("9", "RUNNABLE", "busy.loop()")],
      deadlocks: [],
    };
    seriesMock.mockResolvedValue([dump, dump]);
    wallMock.mockResolvedValue({ totalOffCpuMs: 0 });
    await hangAnalysis(jvmTarget, { samples: 2, intervalMs: 0, cpuProbeMs: 500 });
    expect(wallMock).toHaveBeenCalledWith(jvmTarget, { durationMs: 500 });
  });
});

describe("hangAnalysis runtime dispatch", () => {
  it("maps goroutine states to thread dump states for go targets", async () => {
    goroutineMock.mockResolvedValue({
      timestamp: new Date(),
      goroutines: [
        { id: 1, state: "running", stack: ["main()"] },
        { id: 2, state: "waiting", stack: ["chan.recv()"] },
        { id: 3, state: "sleep", stack: ["time.sleep()"] },
      ],
    });
    const result = await hangAnalysis(goTarget, { samples: 2, intervalMs: 0 });
    expect(goroutineMock).toHaveBeenCalledTimes(2);
    expect(result.dumps).toHaveLength(2);
    expect(result.dumps[0]?.threads.map((entry) => entry.state)).toEqual([
      "RUNNABLE",
      "WAITING",
      "UNKNOWN",
    ]);
    expect(result.dumps[0]?.threads[0]?.frames).toEqual([{ line: "main()" }]);
    expect(result.dumps[0]?.deadlocks).toEqual([]);
  });

  it("maps python stacks into unknown-state thread dumps", async () => {
    pythonDumpMock.mockResolvedValue([
      { name: "MainThread", threadId: 11, frames: [{ frame: "app.run()" }] },
    ]);
    const result = await hangAnalysis(pythonTarget, { samples: 2, intervalMs: 0 });
    expect(pythonDumpMock).toHaveBeenCalledTimes(2);
    expect(result.dumps[0]?.threads[0]).toMatchObject({
      name: "MainThread",
      id: "11",
      state: "UNKNOWN",
    });
    expect(result.dumps[0]?.threads[0]?.frames).toEqual([{ line: "app.run()" }]);
  });

  it("rejects unsupported runtimes with InvalidTarget", async () => {
    await expect(
      hangAnalysis(rustTarget, { samples: 1, intervalMs: 0 }),
    ).rejects.toMatchObject({
      type: "perf",
      code: PerfErrorCode.InvalidTarget,
      message: "hangAnalysis does not support runtime rust dumps",
      suggestions: ["Use JVM, Go or Python targets for hang triage."],
    });
    await expect(hangAnalysis(rustTarget)).rejects.toBeInstanceOf(PerfError);
  });

  it("samples native targets via eu-stack", async () => {
    euStackMock.mockResolvedValue(nativeDump("main+0x10"));
    const result = await hangAnalysis(nativeTarget, { samples: 2, intervalMs: 0 });
    expect(euStackMock).toHaveBeenCalledTimes(2);
    expect(result.dumps).toHaveLength(2);
    expect(result.dumps[0]?.threads[0]).toMatchObject({ id: "1", native: true });
  });

  it("falls back to pstack for native targets when eu-stack fails", async () => {
    euStackMock.mockRejectedValue(new Error("no eu-stack"));
    pstackMock.mockResolvedValue(nativeDump("pstack-frame"));
    const result = await hangAnalysis(nativeTarget, { samples: 1, intervalMs: 0 });
    expect(euStackMock).toHaveBeenCalledTimes(1);
    expect(pstackMock).toHaveBeenCalledTimes(1);
    expect(result.dumps[0]?.threads[0]?.frames).toEqual([{ line: "pstack-frame" }]);
  });
});
