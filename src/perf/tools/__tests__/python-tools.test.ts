/**
 * Unit tests for the Python toolchain helpers (src/perf/tools/python.ts)
 *
 * The executable locator, ptrace scope reader, command runner and
 * filesystem are mocked so the failure matrix (missing tool, non-zero
 * exit, empty command, missing output) is exercised deterministically.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PerfError, PerfErrorCode } from "../../errors.js";

const findExecutableMock = vi.fn();
const readPtraceScopeMock = vi.fn();
const runnerRunMock = vi.fn();
const fsWriteFileMock = vi.fn();
const fsAccessMock = vi.fn();
const fsReadFileMock = vi.fn();

vi.mock("../../capability.js", () => ({
  findExecutable: findExecutableMock,
}));

vi.mock("../proc.js", () => ({
  readPtraceScope: readPtraceScopeMock,
}));

vi.mock("../../runners/runner.js", () => ({
  LocalCommandRunner: class {
    run = runnerRunMock;
  },
}));

vi.mock("node:fs/promises", () => ({
  default: {
    writeFile: fsWriteFileMock,
    access: fsAccessMock,
    readFile: fsReadFileMock,
  },
}));

const {
  ensurePythonTarget,
  resolvePySpy,
  resolvePythonInterpreter,
  runPythonWrapper,
  checkPySpyAttach,
  runPySpy,
  runCProfileCapture,
} = await import("../python.js");

const pythonTarget = { pid: 100, runtime: "python", source: "pid" } as never;
const unknownTarget = { pid: 101, runtime: "unknown", source: "pid" } as never;

function result(overrides: Partial<{ exitCode: number; stdout: string; stderr: string }> = {}) {
  return { exitCode: 0, stdout: "", stderr: "", durationMs: 5, ...overrides };
}

beforeEach(() => {
  findExecutableMock.mockReset();
  readPtraceScopeMock.mockReset();
  runnerRunMock.mockReset();
  fsWriteFileMock.mockReset();
  fsAccessMock.mockReset();
  fsReadFileMock.mockReset();
  fsWriteFileMock.mockResolvedValue(undefined);
  fsAccessMock.mockResolvedValue(undefined);
  fsReadFileMock.mockResolvedValue(Buffer.from(""));
});

describe("ensurePythonTarget", () => {
  it("rejects remote targets without a local pid", () => {
    expect(() => ensurePythonTarget({ remote: true, pid: 0, runtime: "python" } as never)).toThrow(
      PerfError,
    );
    try {
      ensurePythonTarget({ remote: true, pid: 0, runtime: "python" } as never);
    } catch (error) {
      expect((error as PerfError).suggestions).toContain(
        "Run the analysis through the daemon on the target host.",
      );
    }
  });

  it("rejects non-python runtimes", () => {
    expect(() => ensurePythonTarget({ pid: 1, runtime: "jvm" } as never)).toThrow(
      /is not a Python process/,
    );
  });

  it("accepts python and unknown runtimes", () => {
    expect(() => ensurePythonTarget(pythonTarget)).not.toThrow();
    expect(() => ensurePythonTarget(unknownTarget)).not.toThrow();
  });
});

describe("tool resolution", () => {
  it("resolves py-spy through the capability locator", () => {
    findExecutableMock.mockImplementation(
      (name: string, options?: { toolPaths?: Record<string, string> }) =>
        options?.toolPaths?.[name] ?? "/usr/bin/py-spy",
    );
    expect(resolvePySpy()).toBe("/usr/bin/py-spy");
    expect(resolvePySpy({ toolPaths: { "py-spy": "/opt/py-spy" } })).toBe("/opt/py-spy");
  });

  it("returns undefined when py-spy is missing", () => {
    findExecutableMock.mockReturnValue(undefined);
    expect(resolvePySpy()).toBeUndefined();
  });

  it("prefers the explicit pythonPath over the target", () => {
    expect(
      resolvePythonInterpreter(pythonTarget, { pythonPath: "/venv/bin/python" }),
    ).toBe("/venv/bin/python");
  });

  it("falls back to the target pythonPath then python3", () => {
    expect(resolvePythonInterpreter({ pythonPath: "/opt/py" } as never)).toBe("/opt/py");
    expect(resolvePythonInterpreter()).toBe("python3");
    expect(resolvePythonInterpreter({ pythonPath: "  " } as never)).toBe("python3");
  });
});

describe("runPythonWrapper", () => {
  it("rejects empty commands with InvalidInput", async () => {
    await expect(runPythonWrapper("scalene", [])).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "scalene requires a command to wrap",
    });
  });

  it("throws ToolNotFound with a pip hint when the wrapper is missing", async () => {
    findExecutableMock.mockReturnValue(undefined);
    await expect(runPythonWrapper("kernprof", ["-l", "app.py"])).rejects.toMatchObject({
      code: PerfErrorCode.ToolNotFound,
      suggestions: expect.arrayContaining([
        "Install 'kernprof' (pip install line_profiler) and make sure it is on PATH.",
      ]),
    });
  });

  it("runs the wrapper through the command runner with extra args", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/scalene");
    runnerRunMock.mockResolvedValue(result({ stdout: "profile output" }));
    const outcome = await runPythonWrapper("scalene", ["app.py", "--flag"], {
      extraArgs: ["--json"],
      timeout: 900,
    });
    expect(outcome.stdout).toBe("profile output");
    expect(runnerRunMock).toHaveBeenCalledWith(
      "/usr/bin/scalene",
      ["--json", "app.py", "--flag"],
      expect.objectContaining({ timeout: 900, rawArgs: true }),
    );
  });

  it("wraps unexpected runner failures into CommandFailed", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/viztracer");
    runnerRunMock.mockRejectedValue(new Error("spawn ENOENT"));
    await expect(runPythonWrapper("viztracer", ["app.py"])).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "Failed to run viztracer: spawn ENOENT",
    });
  });

  it("propagates PerfError instances unchanged", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/scalene");
    const original = new PerfError(PerfErrorCode.CommandTimeout, "timed out");
    runnerRunMock.mockRejectedValue(original);
    await expect(runPythonWrapper("scalene", ["app.py"])).rejects.toBe(original);
  });
});

describe("checkPySpyAttach", () => {
  it("reports unavailable when py-spy is missing", async () => {
    findExecutableMock.mockReturnValue(undefined);
    const probe = await checkPySpyAttach();
    expect(probe.available).toBe(false);
    expect(probe.reason).toBe("Executable 'py-spy' was not found");
    expect(probe.suggestions.length).toBe(2);
    expect(readPtraceScopeMock).not.toHaveBeenCalled();
  });

  it("reports restricted when ptrace_scope is above 1", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/py-spy");
    readPtraceScopeMock.mockResolvedValue(2);
    const probe = await checkPySpyAttach();
    expect(probe.available).toBe(false);
    expect(probe.reason).toBe("ptrace_scope is 2, py-spy attach is restricted");
    expect(probe.suggestions).toContain(
      "Run with sudo or grant CAP_SYS_PTRACE to the py-spy process.",
    );
  });

  it("treats scope 1 as restricted except for descendant targets", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/py-spy");
    readPtraceScopeMock.mockResolvedValue(1);
    const probe = await checkPySpyAttach();
    expect(probe.available).toBe(false);
    expect(probe.reason).toBe(
      "ptrace_scope is 1, py-spy attach works only for descendant targets",
    );
    expect(probe.suggestions).toContain(
      "Attach only to processes it launched (the profiler must be an ancestor of the target).",
    );
  });

  it("treats an unreadable scope as attachable", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/py-spy");
    readPtraceScopeMock.mockResolvedValue(undefined);
    const probe = await checkPySpyAttach();
    expect(probe.available).toBe(true);
  });
});

describe("runPySpy", () => {
  it("throws ToolNotFound when py-spy is missing", async () => {
    findExecutableMock.mockReturnValue(undefined);
    await expect(runPySpy(["dump", "100"])).rejects.toMatchObject({
      code: PerfErrorCode.ToolNotFound,
      message: "Executable 'py-spy' was not found",
    });
  });

  it("maps permission errors to PermissionDenied with capability advice", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/py-spy");
    runnerRunMock.mockResolvedValue(
      result({ exitCode: 1, stderr: "Operation not permitted (os error 1)" }),
    );
    await expect(runPySpy(["dump", "100"])).rejects.toMatchObject({
      code: PerfErrorCode.PermissionDenied,
      message: "py-spy failed: Operation not permitted (os error 1)",
      suggestions: expect.arrayContaining([
        "Run with sudo or grant CAP_SYS_PTRACE to the py-spy process.",
      ]),
    });
  });

  it("maps other failures to AttachFailed", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/py-spy");
    runnerRunMock.mockResolvedValue(result({ exitCode: 1, stderr: "no such process" }));
    await expect(runPySpy(["dump", "999"])).rejects.toMatchObject({
      code: PerfErrorCode.AttachFailed,
      suggestions: expect.arrayContaining([
        "Verify the target process is still running and accessible.",
      ]),
    });
  });

  it("keeps the message short when stderr is empty", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/py-spy");
    runnerRunMock.mockResolvedValue(result({ exitCode: 3, stderr: "" }));
    await expect(runPySpy(["dump", "100"])).rejects.toMatchObject({
      message: "py-spy failed",
    });
  });

  it("returns the runner result on success", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/py-spy");
    runnerRunMock.mockResolvedValue(result({ stdout: "main;run 5" }));
    const outcome = await runPySpy(["dump", "100"], { timeout: 500, toolPaths: {} });
    expect(outcome.stdout).toBe("main;run 5");
    expect(runnerRunMock).toHaveBeenCalledWith("/usr/bin/py-spy", ["dump", "100"], {
      timeout: 500,
    });
  });
});

describe("runCProfileCapture", () => {
  it("rejects empty commands with InvalidInput", async () => {
    await expect(runCProfileCapture([])).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "cProfile requires a command to run",
    });
  });

  it("materializes -c snippets into a temp script", async () => {
    runnerRunMock.mockResolvedValue(result());
    const outcome = await runCProfileCapture(["-c", "print('hi')", "extra"]);
    expect(fsWriteFileMock).toHaveBeenCalledTimes(1);
    const [script, content] = fsWriteFileMock.mock.calls[0] as [string, string];
    expect(script).toMatch(/^\/tmp\/cprofile-src-.*\.py$/);
    expect(content).toBe("print('hi')");
    expect(runnerRunMock).toHaveBeenCalledWith(
      "python3",
      ["-m", "cProfile", "-o", expect.stringMatching(/^\/tmp\/cprofile-.*\.prof$/), script, "extra"],
      { rawArgs: true },
    );
    expect(outcome.file).toMatch(/^\/tmp\/cprofile-.*\.prof$/);
    expect(outcome.stderr).toBe("");
  });

  it("runs script commands without a temp file", async () => {
    runnerRunMock.mockResolvedValue(result());
    await runCProfileCapture(["app.py", "--fast"], { pythonPath: "/venv/bin/python" });
    expect(fsWriteFileMock).not.toHaveBeenCalled();
    expect(runnerRunMock).toHaveBeenCalledWith(
      "/venv/bin/python",
      ["-m", "cProfile", "-o", expect.any(String), "app.py", "--fast"],
      { rawArgs: true },
    );
  });

  it("reports CommandFailed with the first stderr lines on non-zero exit", async () => {
    runnerRunMock.mockResolvedValue(
      result({ exitCode: 2, stderr: "Traceback\n  line 2\n  line 3\n  line 4\n  line 5\n  line 6" }),
    );
    await expect(runCProfileCapture(["app.py"])).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "cProfile run failed: Traceback\n  line 2\n  line 3\n  line 4\n  line 5",
    });
  });

  it("reports OutputParseError when the profile file is missing", async () => {
    runnerRunMock.mockResolvedValue(result());
    fsAccessMock.mockRejectedValue(new Error("ENOENT"));
    await expect(runCProfileCapture(["app.py"])).rejects.toMatchObject({
      code: PerfErrorCode.OutputParseError,
      message: "cProfile did not produce a profile file",
    });
  });
});
