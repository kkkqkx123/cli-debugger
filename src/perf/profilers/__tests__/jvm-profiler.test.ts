/**
 * Unit tests for JvmProfiler (src/perf/profilers/jvm.ts)
 *
 * JFR tooling, async-profiler, JDK tools and the remote runner are mocked
 * so capture/streaming flows and their failure matrix run deterministically.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PerfErrorCode } from "../../errors.js";

const captureJfrMock = vi.fn();
const captureJfrRemoteMock = vi.fn();
const dumpJfrRecordingMock = vi.fn();
const printJfrFileMock = vi.fn();
const startJfrRecordingMock = vi.fn();
const stopJfrRecordingMock = vi.fn();
const runAsyncProfilerMock = vi.fn();
const readCollapsedFileMock = vi.fn();
const ensureJvmTargetMock = vi.fn();
const runJdkToolMock = vi.fn();
const runJattachMock = vi.fn();
const parseFoldedStacksMock = vi.fn();
const parsePerfOffCpuMock = vi.fn();
const isJstatdEndpointMock = vi.fn();
const supportsJfrStreamingMock = vi.fn();
const startRemoteRecordingMock = vi.fn();
const dumpRemoteRecordingMock = vi.fn();
const stopRemoteRecordingMock = vi.fn();
const findExecutableMock = vi.fn();
const runnerRunMock = vi.fn();

vi.mock("../../tools/jfr.js", () => ({
  captureJfr: captureJfrMock,
  captureJfrRemote: captureJfrRemoteMock,
  dumpJfrRecording: dumpJfrRecordingMock,
  printJfrFile: printJfrFileMock,
  startJfrRecording: startJfrRecordingMock,
  stopJfrRecording: stopJfrRecordingMock,
}));

vi.mock("../../tools/async-profiler.js", () => ({
  runAsyncProfiler: runAsyncProfilerMock,
  readCollapsedFile: readCollapsedFileMock,
}));

vi.mock("../../tools/jdk.js", () => ({
  ensureJvmTarget: ensureJvmTargetMock,
  runJdkTool: runJdkToolMock,
  runJattach: runJattachMock,
}));

vi.mock("../../parsers/native/perf-report.js", () => ({
  parseFoldedStacks: parseFoldedStacksMock,
}));

vi.mock("../../parsers/native/perf-offcpu.js", () => ({
  parsePerfOffCpu: parsePerfOffCpuMock,
}));

vi.mock("../../runners/remote.js", () => ({
  isJstatdEndpoint: isJstatdEndpointMock,
  supportsJfrStreaming: supportsJfrStreamingMock,
}));

vi.mock("../../jmx/flight-recorder.js", () => ({
  startRemoteRecording: startRemoteRecordingMock,
  dumpRemoteRecording: dumpRemoteRecordingMock,
  stopRemoteRecording: stopRemoteRecordingMock,
}));

vi.mock("../../capability.js", () => ({
  findExecutable: findExecutableMock,
}));

vi.mock("../../runners/runner.js", () => ({
  LocalCommandRunner: class {
    run = runnerRunMock;
  },
}));

const { JvmProfiler } = await import("../jvm.js");

const jvmTarget = { pid: 7, runtime: "jvm", source: "pid" } as never;
const remoteJmxEndpoint = "service:jmx:rmi:///jndi/rmi://host:9999/jmxrmi";
const remoteJmxTarget = {
  pid: 0,
  runtime: "jvm",
  source: "pid",
  remote: true,
  jmxEndpoint: remoteJmxEndpoint,
} as never;

function summary(name = "rec") {
  return {
    file: `${name}.jfr`,
    durationMs: 5000,
    gc: { count: 1, totalPauseMs: 10, maxPauseMs: 10 },
    compilation: { totalMs: 5, hotMethods: [] },
    threads: { maxThreadCount: 10, blockedEvents: 0 },
    exceptions: [],
  };
}

beforeEach(() => {
  captureJfrMock.mockReset().mockResolvedValue(summary());
  captureJfrRemoteMock.mockReset().mockResolvedValue(summary("remote"));
  dumpJfrRecordingMock.mockReset().mockResolvedValue({ file: "/tmp/rec.jfr", bytes: 10 });
  printJfrFileMock.mockReset().mockResolvedValue(summary("dumped"));
  startJfrRecordingMock.mockReset().mockResolvedValue("rec1");
  stopJfrRecordingMock.mockReset().mockResolvedValue(undefined);
  runAsyncProfilerMock.mockReset().mockResolvedValue({ file: "/tmp/collapsed.txt" });
  readCollapsedFileMock.mockReset().mockResolvedValue([]);
  ensureJvmTargetMock.mockReset();
  runJdkToolMock.mockReset().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "", durationMs: 5 });
  runJattachMock.mockReset().mockResolvedValue({ exitCode: 0, stdout: "attached", stderr: "", durationMs: 5 });
  parseFoldedStacksMock.mockReset();
  parsePerfOffCpuMock.mockReset();
  isJstatdEndpointMock.mockReset().mockReturnValue(false);
  supportsJfrStreamingMock.mockReset().mockReturnValue(true);
  startRemoteRecordingMock.mockReset().mockResolvedValue(1);
  dumpRemoteRecordingMock.mockReset().mockResolvedValue({ file: "/tmp/remote.jfr", bytes: 5 });
  stopRemoteRecordingMock.mockReset().mockResolvedValue(undefined);
  findExecutableMock.mockReset().mockReturnValue("/usr/bin/jhsdb");
  runnerRunMock.mockReset().mockResolvedValue({ exitCode: 0, stdout: "core ok", stderr: "", durationMs: 5 });
});

describe("jfr capture", () => {
  it("captures a local JFR with default duration", async () => {
    const profiler = new JvmProfiler();
    const outcome = await profiler.jfr(jvmTarget);
    expect(captureJfrMock).toHaveBeenCalledWith(jvmTarget, { durationMs: 15000 });
    expect(outcome.file).toBe("rec.jfr");
    expect(captureJfrRemoteMock).not.toHaveBeenCalled();
  });

  it("streams remote JMX service URLs through captureJfrRemote", async () => {
    const profiler = new JvmProfiler();
    const outcome = await profiler.jfr(remoteJmxTarget, {
      durationMs: 3000,
      settings: "profile",
      jmxUser: "admin",
      jmxPassword: "secret",
    });
    expect(captureJfrRemoteMock).toHaveBeenCalledWith(
      expect.objectContaining({
        jmxUrl: remoteJmxEndpoint,
        user: "admin",
        password: "secret",
        settings: "profile",
        durationMs: 3000,
      }),
    );
    expect(outcome.file).toBe("remote.jfr");
    expect(captureJfrMock).not.toHaveBeenCalled();
  });

  it("uses the local capture path for jstatd remote targets", async () => {
    isJstatdEndpointMock.mockReturnValue(true);
    const profiler = new JvmProfiler();
    await profiler.jfr(remoteJmxTarget);
    expect(captureJfrMock).toHaveBeenCalled();
    expect(captureJfrRemoteMock).not.toHaveBeenCalled();
  });

  it("parses existing jfr files without a target", async () => {
    const profiler = new JvmProfiler();
    const outcome = await profiler.jfrFromFile("/tmp/existing.jfr");
    expect(printJfrFileMock).toHaveBeenCalledWith(
      "/tmp/existing.jfr",
      undefined,
      expect.anything(),
    );
    expect(outcome.file).toBe("dumped.jfr");
  });

  it("starts and dumps recordings manually", async () => {
    const profiler = new JvmProfiler();
    const name = await profiler.jfrStart(jvmTarget, { name: "manual", durationSecs: 30 });
    expect(name).toBe("rec1");
    expect(startJfrRecordingMock).toHaveBeenCalledWith(
      jvmTarget,
      expect.objectContaining({ name: "manual", durationSecs: 30 }),
    );
    const dump = await profiler.jfrDump(jvmTarget, "rec1", { file: "/tmp/x.jfr" });
    expect(dump).toEqual({ file: "/tmp/rec.jfr", bytes: 10 });
    expect(dumpJfrRecordingMock).toHaveBeenCalledWith(
      jvmTarget,
      "rec1",
      expect.objectContaining({ file: "/tmp/x.jfr" }),
    );
  });
});

describe("jfrStream", () => {
  it("rejects invalid intervals with InvalidInput", async () => {
    const profiler = new JvmProfiler();
    await expect(profiler.jfrStream(jvmTarget, { intervalMs: 0 })).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "Invalid JFR stream interval: 0",
    });
  });

  it("streams local recordings and stops them on cancel", async () => {
    const profiler = new JvmProfiler();
    const samples: string[] = [];
    const handle = await profiler.jfrStream(jvmTarget, {
      intervalMs: 5,
      onSample: (entry) => samples.push(entry.file),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await handle.cancel();
    const collected = await handle.wait();
    expect(samples.length).toBeGreaterThan(0);
    expect(collected).toEqual(expect.arrayContaining([summary("dumped")]));
    expect(startJfrRecordingMock).toHaveBeenCalledTimes(1);
    expect(stopJfrRecordingMock).toHaveBeenCalledWith(jvmTarget, "rec1", expect.anything());
    expect(stopJfrRecordingMock).toHaveBeenCalledTimes(1);
  });

  it("keeps streaming when a dump fails transiently", async () => {
    dumpJfrRecordingMock
      .mockRejectedValueOnce(new Error("attach busy"))
      .mockResolvedValue({ file: "/tmp/rec.jfr", bytes: 10 });
    const profiler = new JvmProfiler();
    const handle = await profiler.jfrStream(jvmTarget, { intervalMs: 5 });
    await new Promise((resolve) => setTimeout(resolve, 25));
    await handle.cancel();
    const collected = await handle.wait();
    expect(collected.length).toBeGreaterThanOrEqual(1);
    expect(stopJfrRecordingMock).toHaveBeenCalledTimes(1);
  });

  it("rejects remote streaming when the endpoint does not support JFR", async () => {
    supportsJfrStreamingMock.mockReturnValue(false);
    const profiler = new JvmProfiler();
    await expect(profiler.jfrStream(remoteJmxTarget, { intervalMs: 10 })).rejects.toMatchObject({
      code: PerfErrorCode.InvalidTarget,
      message: "Remote JFR streaming needs a direct JMX service URL",
      suggestions: ["Use service:jmx:rmi:///jndi/rmi://host:port/jmxrmi."],
    });
  });

  it("streams remote recordings through the flight-recorder helpers", async () => {
    const profiler = new JvmProfiler();
    const handle = await profiler.jfrStream(remoteJmxTarget, {
      intervalMs: 5,
      jmxUser: "admin",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await handle.cancel();
    const collected = await handle.wait();
    expect(startRemoteRecordingMock).toHaveBeenCalledWith(
      expect.objectContaining({ url: remoteJmxEndpoint, user: "admin" }),
    );
    expect(collected).toEqual(expect.arrayContaining([summary("dumped")]));
    expect(stopRemoteRecordingMock).toHaveBeenCalledWith(expect.anything(), 1);
  });
});

describe("async-profiler wrappers", () => {
  it("normalizes collapsed stacks into a CpuProfile", async () => {
    readCollapsedFileMock.mockResolvedValue(["main;a 5", "main;b 3"]);
    parseFoldedStacksMock.mockReturnValue({
      tool: "async-profiler",
      durationMs: 4000,
      sampleCount: 2,
      foldedStacks: ["main;a 5"],
      hotSpots: [{ symbol: "main;a", percentage: 100 }],
    });
    const profiler = new JvmProfiler();
    const outcome = await profiler.asyncCpu(jvmTarget, { durationMs: 4000 });
    expect(runAsyncProfilerMock).toHaveBeenCalledWith(
      jvmTarget,
      "cpu",
      expect.objectContaining({ durationMs: 4000 }),
    );
    expect(parseFoldedStacksMock).toHaveBeenCalledWith("main;a 5\nmain;b 3", {
      durationMs: 4000,
      tool: "async-profiler",
    });
    expect(outcome.sampleCount).toBe(2);
  });

  it("parses wall-clock samples through the off-cpu parser", async () => {
    parsePerfOffCpuMock.mockReturnValue({
      tool: "async-profiler",
      durationMs: 1000,
      totalOffCpuMs: 500,
      entries: [],
    });
    const profiler = new JvmProfiler();
    const outcome = await profiler.wall(jvmTarget, { durationMs: 1000 });
    expect(runAsyncProfilerMock).toHaveBeenCalledWith(jvmTarget, "wall", expect.anything());
    expect(parsePerfOffCpuMock).toHaveBeenCalledWith("", { durationMs: 1000, tool: "async-profiler" });
    expect(outcome.totalOffCpuMs).toBe(500);
  });

  it("aggregates allocation samples by top frame", async () => {
    readCollapsedFileMock.mockResolvedValue([
      "app;allocSite 10",
      "app;allocSite 5",
      "app;other 3",
      "no-semicolon 9",
    ]);
    const profiler = new JvmProfiler();
    const outcome = await profiler.alloc(jvmTarget);
    expect(outcome.topAllocs).toEqual([
      { location: "allocSite", sizeBytes: 15, count: 15 },
      { location: "other", sizeBytes: 3, count: 3 },
    ]);
    expect(outcome.timeline).toEqual([]);
  });

  it("aggregates lock contention totals per monitor", async () => {
    readCollapsedFileMock.mockResolvedValue(["lockA;path 120", "no-semicolon 5", "lockA;other 30"]);
    const profiler = new JvmProfiler();
    const outcome = await profiler.lock(jvmTarget, { durationMs: 2000 });
    expect(runAsyncProfilerMock).toHaveBeenCalledWith(
      jvmTarget,
      "lock",
      expect.objectContaining({ durationMs: 2000 }),
    );
    expect(outcome.contentions).toEqual([
      { lock: "lockA;path", waiters: 1, totalWaitMs: 120 },
      { lock: "lockA;other", waiters: 1, totalWaitMs: 30 },
    ]);
    expect(outcome.deadlocks).toEqual([]);
  });
});

describe("jinfo / jattach / jhsdb / nativeMemory", () => {
  it("parses jinfo flag tokens", async () => {
    runJdkToolMock.mockResolvedValue({
      exitCode: 0,
      stdout: "-XX:+UseG1GC -XX:MaxHeapSize=1024m ignored-token -XX:-UseCompressedOops",
      stderr: "",
      durationMs: 5,
    });
    const profiler = new JvmProfiler();
    const outcome = await profiler.jinfo(jvmTarget);
    expect(runJdkToolMock).toHaveBeenCalledWith("jinfo", jvmTarget, ["-flags", "7"], expect.anything());
    expect(outcome.flags).toEqual([
      { name: "UseG1GC", value: "true", manageable: false },
      { name: "MaxHeapSize", value: "1024m", manageable: false },
      { name: "UseCompressedOops", value: "false", manageable: false },
    ]);
  });

  it("bridges jattach commands", async () => {
    const profiler = new JvmProfiler();
    const outcome = await profiler.jattach(jvmTarget, { command: "heapdump", args: ["--all"] });
    expect(runJattachMock).toHaveBeenCalledWith(7, "heapdump", ["--all"], expect.anything());
    expect(outcome).toBe("attached");
  });

  it("throws ToolNotFound when jhsdb is missing", async () => {
    findExecutableMock.mockReturnValue(undefined);
    const profiler = new JvmProfiler();
    await expect(profiler.jhsdb({ core: "/tmp/core" })).rejects.toMatchObject({
      code: PerfErrorCode.ToolNotFound,
      message: "Executable 'jhsdb' was not found",
      suggestions: ["Install a JDK and ensure jhsdb is on PATH.", "Capture a core with gcore first."],
    });
  });

  it("maps jhsdb failures to CommandFailed", async () => {
    runnerRunMock.mockResolvedValue({ exitCode: 1, stdout: "", stderr: "version mismatch", durationMs: 5 });
    const profiler = new JvmProfiler();
    await expect(profiler.jhsdb({ core: "/tmp/core" })).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "jhsdb failed: version mismatch",
      suggestions: ["Verify the core file matches the JDK version."],
    });
  });

  it("returns jhsdb stdout on success", async () => {
    const profiler = new JvmProfiler();
    await expect(profiler.jhsdb({ core: "/tmp/core", command: ["-Ii"] })).resolves.toBe("core ok");
    expect(runnerRunMock).toHaveBeenCalledWith(
      "/usr/bin/jhsdb",
      ["jmap", "--core", "/tmp/core", "-Ii"],
      expect.objectContaining({ rawArgs: true }),
    );
  });

  it("parses the real jcmd native memory summary format", async () => {
    runJdkToolMock.mockResolvedValue({
      exitCode: 0,
      stdout:
        "7:\n\nNative Memory Tracking:\n\nTotal: reserved=3510774KB, committed=196462KB\n-                 Java Heap (reserved=2039808KB, committed=131072KB)\n                            (mmap: reserved=2039808KB, committed=131072KB)\n-                     Class (reserved=1995KB, committed=1895KB)\n-                    Thread (reserved=20645KB, committed=20645KB)\n",
      stderr: "",
      durationMs: 5,
    });
    const profiler = new JvmProfiler();
    const outcome = await profiler.nativeMemory(jvmTarget);
    expect(runJdkToolMock).toHaveBeenCalledWith(
      "jcmd",
      jvmTarget,
      ["7", "VM.native_memory", "summary"],
      expect.anything(),
    );
    expect(outcome.categories).toEqual([
      { name: "Java Heap", bytes: 131072 * 1024, reservedBytes: 2039808 * 1024 },
      { name: "Class", bytes: 1895 * 1024, reservedBytes: 1995 * 1024 },
      { name: "Thread", bytes: 20645 * 1024, reservedBytes: 20645 * 1024 },
    ]);
  });

  it("rejects when native memory tracking is disabled", async () => {
    runJdkToolMock.mockResolvedValue({
      exitCode: 0,
      stdout: "7:\nNative memory tracking is not enabled\n",
      stderr: "",
      durationMs: 5,
    });
    const profiler = new JvmProfiler();
    await expect(profiler.nativeMemory(jvmTarget)).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "Native memory tracking is not enabled for PID 7",
    });
  });

  it("throws OutputParseError when no category lines are present", async () => {
    runJdkToolMock.mockResolvedValue({
      exitCode: 0,
      stdout: "7:\n\nNative Memory Tracking:\n\nTotal: reserved=1KB, committed=1KB\n",
      stderr: "",
      durationMs: 5,
    });
    const profiler = new JvmProfiler();
    await expect(profiler.nativeMemory(jvmTarget)).rejects.toMatchObject({
      code: PerfErrorCode.OutputParseError,
    });
  });
});
