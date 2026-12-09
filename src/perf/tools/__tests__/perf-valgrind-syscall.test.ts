/**
 * Unit tests for perf / valgrind / syscall tool helpers
 * (src/perf/tools/perf.ts, valgrind.ts, syscall.ts)
 *
 * The executable locator, kernel paranoid reader, command runner and
 * filesystem are mocked so the failure matrix (missing tool, restricted
 * kernel, non-zero exit, empty input) is exercised deterministically.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PerfError, PerfErrorCode } from "../../errors.js";

const findExecutableMock = vi.fn();
const readPerfEventParanoidMock = vi.fn();
const runnerRunMock = vi.fn();
const runnerRunAsyncMock = vi.fn();
const fsMkdirMock = vi.fn();
const fsMkdtempMock = vi.fn();

vi.mock("../../capability.js", () => ({
  findExecutable: findExecutableMock,
}));

vi.mock("../proc.js", () => ({
  readPerfEventParanoid: readPerfEventParanoidMock,
}));

vi.mock("../../runners/runner.js", () => ({
  LocalCommandRunner: class {
    run = runnerRunMock;
    runAsync = runnerRunAsyncMock;
  },
}));

vi.mock("node:fs/promises", () => ({
  default: {
    mkdir: fsMkdirMock,
    mkdtemp: fsMkdtempMock,
  },
}));

const perf = await import("../perf.js");
const valgrind = await import("../valgrind.js");
const syscall = await import("../syscall.js");

function result(overrides: Partial<{ exitCode: number; stdout: string; stderr: string; truncated: boolean }> = {}) {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    durationMs: 5,
    ...overrides,
  };
}

const asyncHandle = () => ({
  cancel: vi.fn(async () => undefined),
  wait: vi.fn(async () => result({ exitCode: -1, stdout: "sample output" })),
});

const IS_UNIX = process.platform !== "win32";

beforeEach(() => {
  findExecutableMock.mockReset();
  findExecutableMock.mockReturnValue("/usr/bin/tool");
  readPerfEventParanoidMock.mockReset();
  readPerfEventParanoidMock.mockResolvedValue(1);
  runnerRunMock.mockReset();
  runnerRunMock.mockResolvedValue(result());
  runnerRunAsyncMock.mockReset();
  fsMkdirMock.mockReset();
  fsMkdirMock.mockResolvedValue(undefined);
  fsMkdtempMock.mockReset();
  fsMkdtempMock.mockResolvedValue("/tmp/valgrind-x");
  if (IS_UNIX) {
    // process.geteuid only exists on unix; the tested helpers rely on it.
    vi.spyOn(process, "geteuid").mockReturnValue(1000);
  }
});

describe.skipIf(!IS_UNIX)("perf availability", () => {
  it("reports missing perf binaries", async () => {
    findExecutableMock.mockReturnValue(undefined);
    const probe = await perf.checkPerfAvailable();
    expect(probe.available).toBe(false);
    expect(probe.reason).toBe("Executable 'perf' was not found");
    expect(probe.suggestions).toContain(
      "Install linux-tools / linux-perf matching the running kernel.",
    );
  });

  it("reports restricted paranoid levels for unprivileged users", async () => {
    readPerfEventParanoidMock.mockResolvedValue(3);
    const probe = await perf.checkPerfAvailable();
    expect(probe.available).toBe(false);
    expect(probe.reason).toBe(
      "kernel.perf_event_paranoid is 3, unprivileged sampling is restricted",
    );
    expect(probe.suggestions).toContain("Run with CAP_PERFMON or as root.");
  });

  it("treats root as privileged regardless of paranoid level", async () => {
    vi.spyOn(process, "geteuid").mockReturnValue(0);
    readPerfEventParanoidMock.mockResolvedValue(3);
    const probe = await perf.checkPerfAvailable();
    expect(probe.available).toBe(true);
  });

  it("treats paranoid <= 1 as available", async () => {
    const probe = await perf.checkPerfAvailable();
    expect(probe).toEqual({ available: true, suggestions: [] });
  });

  it("ensurePerfAvailable throws ToolNotFound when perf is missing", async () => {
    findExecutableMock.mockReturnValue(undefined);
    await expect(perf.ensurePerfAvailable()).rejects.toMatchObject({
      code: PerfErrorCode.ToolNotFound,
      message: "Executable 'perf' was not found",
    });
  });

  it("ensurePerfAvailable throws PermissionDenied on restricted kernels", async () => {
    readPerfEventParanoidMock.mockResolvedValue(2);
    await expect(perf.ensurePerfAvailable()).rejects.toMatchObject({
      code: PerfErrorCode.PermissionDenied,
      message: "perf is restricted by kernel.perf_event_paranoid=2",
    });
  });

  it("ensurePerfAvailable returns the resolved executable", async () => {
    findExecutableMock.mockImplementation(
      (name: string, options?: { toolPaths?: Record<string, string> }) =>
        options?.toolPaths?.[name] ?? "/usr/bin/tool",
    );
    await expect(perf.ensurePerfAvailable({ toolPaths: { perf: "/opt/perf" } })).resolves.toBe(
      "/opt/perf",
    );
  });
});

describe.skipIf(!IS_UNIX)("perf subcommands", () => {
  it("runs perf stat with an event filter", async () => {
    const outcome = await perf.runPerfStat(1234, { durationMs: 2000, events: ["cpu-cycles", "branches"] });
    expect(runnerRunMock).toHaveBeenCalledWith(
      "/usr/bin/tool",
      ["stat", "-e", "cpu-cycles,branches", "-p", "1234", "sleep", "2"],
      expect.anything(),
    );
    expect(outcome.exitCode).toBe(0);
  });

  it("maps perf stat failures to CommandFailed", async () => {
    runnerRunMock.mockResolvedValue(result({ exitCode: 1, stderr: "permission denied\nmore" }));
    await expect(perf.runPerfStat(1234)).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "perf stat failed for PID 1234: permission denied more",
      suggestions: ["Check CAP_PERFMON and kernel.perf_event_paranoid."],
    });
  });

  it("runs perf record with call graph enabled by default", async () => {
    const outcome = await perf.runPerfRecord(77, { outputDir: "/tmp/perf", frequency: 200 });
    expect(fsMkdirMock).toHaveBeenCalledWith("/tmp/perf", { recursive: true });
    const [executable, args] = runnerRunMock.mock.calls[0] as [string, string[]];
    expect(executable).toBe("/usr/bin/tool");
    expect(args).toEqual([
      "record",
      "-p",
      "77",
      "-F",
      "200",
      "-g",
      "-o",
      expect.stringMatching(/^\/tmp\/perf\/perf-77-\d+\.data$/),
      "--",
      "sleep",
      "5",
    ]);
    expect(outcome.dataFile).toContain("perf-77-");
    expect(outcome.durationMs).toBe(5000);
  });

  it("omits call graphs when callGraph is false", async () => {
    await perf.runPerfRecord(77, { callGraph: false, durationMs: 1000 });
    const [, args] = runnerRunMock.mock.calls[0] as [string, string[]];
    expect(args).not.toContain("-g");
  });

  it("maps perf record failures to CommandFailed", async () => {
    runnerRunMock.mockResolvedValue(result({ exitCode: 1, stderr: "target gone" }));
    await expect(perf.runPerfRecord(77)).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "perf record failed for PID 77: target gone",
    });
  });

  it("runs perf report with folded output when requested", async () => {
    await perf.runPerfReport("/tmp/perf.data", { folded: true });
    expect(runnerRunMock).toHaveBeenCalledWith(
      "/usr/bin/tool",
      ["report", "-i", "/tmp/perf.data", "--stdio", "--folded"],
      expect.anything(),
    );
    await perf.runPerfReport("/tmp/perf.data");
    expect(runnerRunMock).toHaveBeenLastCalledWith(
      "/usr/bin/tool",
      ["report", "-i", "/tmp/perf.data", "--stdio"],
      expect.anything(),
    );
  });

  it("maps perf report failures to CommandFailed", async () => {
    runnerRunMock.mockResolvedValue(result({ exitCode: 1, stderr: "corrupt data" }));
    await expect(perf.runPerfReport("/tmp/perf.data")).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "perf report failed: corrupt data",
      suggestions: ["Verify the perf.data file is readable and complete."],
    });
  });

  it("runs perf lock and c2c with sleep windows", async () => {
    await perf.runPerfLock(55, { durationMs: 3000 });
    expect(runnerRunMock).toHaveBeenLastCalledWith(
      "/usr/bin/tool",
      ["lock", "record", "-p", "55", "sleep", "3"],
      expect.anything(),
    );
    await perf.runPerfC2c(55, { durationMs: 1000, outputDir: "/tmp/c2c" });
    expect(runnerRunMock).toHaveBeenLastCalledWith(
      "/usr/bin/tool",
      ["c2c", "record", "-p", "55", "-o", expect.stringMatching(/^\/tmp\/c2c\/c2c-55-\d+\.data$/), "--", "sleep", "1"],
      expect.anything(),
    );
  });

  it("maps c2c failures to CommandFailed with hardware advice", async () => {
    runnerRunMock.mockResolvedValue(result({ exitCode: 1, stderr: "no counters" }));
    await expect(perf.runPerfC2c(55)).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      suggestions: ["c2c needs supported hardware counters; try perf lock or helgrind instead."],
    });
  });

  it("wraps unexpected runner errors into CommandFailed", async () => {
    runnerRunMock.mockRejectedValue(new Error("spawn ENOENT"));
    await expect(perf.runPerfStat(1)).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "Failed to run perf: spawn ENOENT",
    });
  });
});

describe.skipIf(!IS_UNIX)("valgrind family", () => {
  it("throws ToolNotFound with install hints when valgrind is missing", () => {
    findExecutableMock.mockReturnValue(undefined);
    expect(() => valgrind.ensureExecutable("valgrind")).toThrow(PerfError);
    try {
      valgrind.ensureExecutable("valgrind");
    } catch (error) {
      expect((error as PerfError).suggestions).toEqual([
        "Install 'valgrind' and make sure it is on PATH.",
        'Set plugins.perf.toolPaths["valgrind"] explicitly.',
      ]);
    }
  });

  it("rejects empty commands for wrapped tools", async () => {
    await expect(valgrind.runMassif([])).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "valgrind requires a command to wrap",
    });
  });

  it("runs massif with the massif out file", async () => {
    const outcome = await valgrind.runMassif(["app"], { outputFile: "/tmp/m.out" });
    expect(runnerRunMock).toHaveBeenCalledWith(
      "/usr/bin/tool",
      ["--tool=massif", "--massif-out-file=/tmp/m.out", "app"],
      expect.objectContaining({ rawArgs: true }),
    );
    expect(outcome.file).toBe("/tmp/m.out");
  });

  it("creates a temp output file for callgrind and cachegrind", async () => {
    const callgrind = await valgrind.runCallgrind(["app"]);
    expect(callgrind.file).toBe("/tmp/valgrind-x/callgrind.out");
    const cachegrind = await valgrind.runCachegrind(["app"]);
    expect(cachegrind.file).toBe("/tmp/valgrind-x/cachegrind.out");
    const [firstArgs] = [runnerRunMock.mock.calls[0]?.[1]];
    expect(firstArgs).toContain("--tool=callgrind");
  });

  it("selects the helgrind or drd variant", async () => {
    await valgrind.runHelgrind(["app"]);
    expect(runnerRunMock).toHaveBeenLastCalledWith(
      "/usr/bin/tool",
      ["--tool=helgrind", "app"],
      expect.anything(),
    );
    await valgrind.runHelgrind(["app"], { variant: "drd" });
    expect(runnerRunMock).toHaveBeenLastCalledWith(
      "/usr/bin/tool",
      ["--tool=drd", "app"],
      expect.anything(),
    );
  });

  it("runs memcheck with leak checking", async () => {
    const outcome = await valgrind.runMemcheck(["app"]);
    expect(runnerRunMock).toHaveBeenCalledWith(
      "/usr/bin/tool",
      ["--tool=memcheck", "--leak-check=full", "app"],
      expect.anything(),
    );
    expect(outcome.exitCode).toBe(0);
  });

  it("runs heaptrack with the output file and rejects empty commands", async () => {
    await expect(valgrind.runHeaptrack([])).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "heaptrack requires a command to wrap",
    });
    const outcome = await valgrind.runHeaptrack(["app"], { outputFile: "/tmp/ht.dat" });
    expect(runnerRunMock).toHaveBeenCalledWith(
      "/usr/bin/tool",
      ["-o", "/tmp/ht.dat", "app"],
      expect.objectContaining({ rawArgs: true }),
    );
    expect(outcome.file).toBe("/tmp/ht.dat");
  });

  it("wraps unexpected runner errors into CommandFailed", async () => {
    runnerRunMock.mockRejectedValue(new Error("disk full"));
    await expect(valgrind.runMemcheck(["app"])).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "Failed to run valgrind: disk full",
    });
  });
});

describe.skipIf(!IS_UNIX)("syscall tracers", () => {
  it("resolves tracer executables", () => {
    findExecutableMock.mockImplementation(
      (name: string, options?: { toolPaths?: Record<string, string> }) =>
        options?.toolPaths?.[name] ?? "/usr/bin/strace",
    );
    expect(syscall.resolveSyscallExecutable("strace")).toBe("/usr/bin/strace");
    expect(
      syscall.resolveSyscallExecutable("strace", { toolPaths: { strace: "/opt/strace" } }),
    ).toBe("/opt/strace");
  });

  it("throws ToolNotFound when strace is missing", async () => {
    findExecutableMock.mockReturnValue(undefined);
    await expect(syscall.runStraceSummary(100, { durationMs: 10 })).rejects.toMatchObject({
      code: PerfErrorCode.ToolNotFound,
      message: "Executable 'strace' was not found",
    });
  });

  it("runs strace summaries with an async window and cancel", async () => {
    const handle = asyncHandle();
    runnerRunAsyncMock.mockResolvedValue(handle);
    const outcome = await syscall.runStraceSummary(100, { durationMs: 10, followFork: true });
    expect(runnerRunAsyncMock).toHaveBeenCalledWith(
      "/usr/bin/tool",
      ["-c", "-p", "100", "-f"],
      expect.anything(),
    );
    expect(handle.cancel).toHaveBeenCalled();
    expect(outcome.stdout).toBe("sample output");
    expect(outcome.exitCode).toBe(-1);
  });

  it("reports permission denied when strace cannot attach", async () => {
    const handle = asyncHandle();
    handle.wait.mockResolvedValue(
      result({
        exitCode: 1,
        stdout: "",
        stderr: "strace: attach: ptrace(PTRACE_SEIZE, 100): Operation not permitted",
      }),
    );
    runnerRunAsyncMock.mockResolvedValue(handle);
    await expect(syscall.runStraceSummary(100, { durationMs: 10 })).rejects.toMatchObject({
      code: PerfErrorCode.PermissionDenied,
    });
  });

  it("reports an invalid target when ltrace finds no process", async () => {
    const handle = asyncHandle();
    handle.wait.mockResolvedValue(
      result({ exitCode: 1, stdout: "", stderr: "ltrace: No such process" }),
    );
    runnerRunAsyncMock.mockResolvedValue(handle);
    await expect(syscall.runLtraceSummary(200, { durationMs: 10 })).rejects.toMatchObject({
      code: PerfErrorCode.InvalidTarget,
    });
  });

  it("runs ltrace summaries", async () => {
    const handle = asyncHandle();
    runnerRunAsyncMock.mockResolvedValue(handle);
    const outcome = await syscall.runLtraceSummary(200, { durationMs: 10 });
    expect(runnerRunAsyncMock).toHaveBeenCalledWith(
      "/usr/bin/tool",
      ["-c", "-p", "200"],
      expect.anything(),
    );
    expect(outcome.stderr).toBe("");
  });

  it("validates bcc tool names", async () => {
    for (const bad of ["", "  ", "/bin/offcputime", "../offcputime"]) {
      await expect(syscall.runBcc(bad, [], { durationMs: 10 })).rejects.toMatchObject({
        code: PerfErrorCode.InvalidInput,
        message: `Invalid bcc tool name: '${bad}'`,
      });
    }
  });

  it("runs bcc tools and falls back to stderr when stdout is empty", async () => {
    const handle = asyncHandle();
    handle.wait.mockResolvedValue(result({ stdout: "offcpu data" }));
    runnerRunAsyncMock.mockResolvedValue(handle);
    await expect(syscall.runBcc("offcputime", ["-p", "1"], { durationMs: 10 })).resolves.toBe(
      "offcpu data",
    );

    const emptyHandle = asyncHandle();
    emptyHandle.wait.mockResolvedValue(result({ stdout: "", stderr: "kernel trace" }));
    runnerRunAsyncMock.mockResolvedValue(emptyHandle);
    await expect(syscall.runBcc("offcputime", [], { durationMs: 10 })).resolves.toBe(
      "kernel trace",
    );
  });

  it("rejects empty bpftrace scripts", async () => {
    await expect(syscall.runBpftrace("  ", { durationMs: 10 })).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "bpftrace script cannot be empty",
    });
  });

  it("runs bpftrace scripts and prefers stderr for probe errors", async () => {
    const handle = asyncHandle();
    handle.wait.mockResolvedValue(result({ stdout: "trace output" }));
    runnerRunAsyncMock.mockResolvedValue(handle);
    await expect(
      syscall.runBpftrace("tracepoint:syscalls:sys_enter_* { @[probe] = count(); }", { durationMs: 10 }),
    ).resolves.toBe("trace output");
    expect(runnerRunAsyncMock).toHaveBeenCalledWith(
      "/usr/bin/tool",
      ["-e", "tracepoint:syscalls:sys_enter_* { @[probe] = count(); }"],
      expect.objectContaining({ rawArgs: true }),
    );

    const errorHandle = asyncHandle();
    errorHandle.wait.mockResolvedValue(result({ stdout: "", stderr: "probe error" }));
    runnerRunAsyncMock.mockResolvedValue(errorHandle);
    await expect(syscall.runBpftrace("BEGIN { }", { durationMs: 10 })).resolves.toBe(
      "probe error",
    );
  });
});
