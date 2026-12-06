/**
 * Unit tests for the PHP toolchain helpers (src/perf/tools/php.ts)
 *
 * The executable locator, ptrace probe, command runner and filesystem are
 * mocked so the failure matrix (missing tool, non-zero exit, empty
 * command, missing output) is exercised deterministically.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PerfErrorCode } from "../../errors.js";

const findExecutableMock = vi.fn();
const checkPtraceAttachMock = vi.fn();
const runnerRunMock = vi.fn();
const fsReaddirMock = vi.fn();
const fsReadFileMock = vi.fn();
const fsStatMock = vi.fn();
const fsMkdirMock = vi.fn();

vi.mock("../../capability.js", () => ({
  findExecutable: findExecutableMock,
}));

vi.mock("../ptrace.js", () => ({
  checkPtraceAttach: checkPtraceAttachMock,
}));

vi.mock("../../runners/runner.js", () => ({
  LocalCommandRunner: class {
    run = runnerRunMock;
  },
}));

vi.mock("node:fs/promises", () => ({
  default: {
    readdir: fsReaddirMock,
    readFile: fsReadFileMock,
    stat: fsStatMock,
    mkdir: fsMkdirMock,
    writeFile: vi.fn(),
  },
}));

const {
  ensurePhpTarget,
  checkPhpSpyAttach,
  expandFpmWorkers,
  runPhpSpy,
  runPhpSpySnapshot,
  runXdebug,
  runPhpSpx,
  runXhprof,
} = await import("../php.js");

// procfs children parsing and /tmp output paths are unix-only behavior.
const IS_UNIX = process.platform !== "win32";


function result(overrides: Partial<{ exitCode: number; stdout: string; stderr: string }> = {}) {
  return { exitCode: 0, stdout: "", stderr: "", durationMs: 5, ...overrides };
}

beforeEach(() => {
  findExecutableMock.mockReset();
  checkPtraceAttachMock.mockReset();
  runnerRunMock.mockReset();
  fsReaddirMock.mockReset();
  fsReadFileMock.mockReset();
  fsStatMock.mockReset();
  fsMkdirMock.mockReset();
});

describe("ensurePhpTarget", () => {
  it("rejects remote targets without a local pid", () => {
    expect(() => ensurePhpTarget({ remote: true, pid: 0, runtime: "php" } as never)).toThrow(
      /Remote PHP targets require execution through the daemon or SSH/,
    );
  });

  it("rejects non-php runtimes", () => {
    expect(() => ensurePhpTarget({ pid: 1, runtime: "jvm" } as never)).toThrow(
      /is not a PHP process/,
    );
  });

  it("accepts php, unknown and native runtimes", () => {
    for (const runtime of ["php", "unknown", "native"]) {
      expect(() => ensurePhpTarget({ pid: 1, runtime } as never)).not.toThrow();
    }
  });
});

describe("checkPhpSpyAttach", () => {
  it("reports unavailable when phpspy is missing", async () => {
    findExecutableMock.mockReturnValue(undefined);
    const probe = await checkPhpSpyAttach();
    expect(probe.available).toBe(false);
    expect(probe.reason).toBe("Executable 'phpspy' was not found");
    expect(checkPtraceAttachMock).not.toHaveBeenCalled();
  });

  it("propagates ptrace restrictions", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/phpspy");
    checkPtraceAttachMock.mockResolvedValue({
      available: false,
      reason: "ptrace_scope is 2",
      suggestions: ["Run with sudo"],
    });
    const probe = await checkPhpSpyAttach();
    expect(probe).toEqual({
      available: false,
      reason: "ptrace_scope is 2",
      suggestions: ["Run with sudo"],
    });
  });

  it("reports available when phpspy and ptrace both work", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/phpspy");
    checkPtraceAttachMock.mockResolvedValue({ available: true, suggestions: [] });
    await expect(checkPhpSpyAttach()).resolves.toEqual({
      available: true,
      suggestions: [],
    });
  });
});

describe("expandFpmWorkers", () => {
  it.skipIf(!IS_UNIX)("collects worker pids from procfs children files", async () => {
    fsReaddirMock.mockResolvedValue(["100", "101"]);
    fsReadFileMock.mockImplementation(async (file: unknown) => {
      const p = String(file);
      if (p.endsWith("/100/children")) return "201 202\n";
      if (p.endsWith("/101/children")) return "203\nbad-token 204\n";
      throw new Error("ENOENT");
    });
    await expect(expandFpmWorkers(42)).resolves.toEqual([201, 202, 203, 204]);
    expect(findExecutableMock).not.toHaveBeenCalled();
  });

  it("falls back to pgrep when procfs is unavailable", async () => {
    fsReaddirMock.mockRejectedValue(new Error("ENOENT"));
    findExecutableMock.mockImplementation((name: string) =>
      name === "pgrep" ? "/usr/bin/pgrep" : undefined,
    );
    runnerRunMock.mockResolvedValue(result({ stdout: "301 302" }));
    await expect(expandFpmWorkers(42)).resolves.toEqual([301, 302]);
    expect(runnerRunMock).toHaveBeenCalledWith("/usr/bin/pgrep", ["-P", "42"], {
      timeout: 5000,
    });
  });

  it("falls back to pgrep when the children files are unreadable", async () => {
    fsReaddirMock.mockResolvedValue(["100"]);
    fsReadFileMock.mockRejectedValue(new Error("EACCES"));
    findExecutableMock.mockReturnValue("/usr/bin/pgrep");
    runnerRunMock.mockResolvedValue(result({ stdout: "401" }));
    await expect(expandFpmWorkers(42)).resolves.toEqual([401]);
  });

  it("returns the master pid when no workers are found anywhere", async () => {
    fsReaddirMock.mockRejectedValue(new Error("ENOENT"));
    findExecutableMock.mockReturnValue(undefined);
    await expect(expandFpmWorkers(42)).resolves.toEqual([42]);
  });

  it("returns the master pid when pgrep fails", async () => {
    fsReaddirMock.mockRejectedValue(new Error("ENOENT"));
    findExecutableMock.mockReturnValue("/usr/bin/pgrep");
    runnerRunMock.mockRejectedValue(new Error("exit 1"));
    await expect(expandFpmWorkers(42)).resolves.toEqual([42]);
  });
});

describe("runPhpSpy", () => {
  it("throws ToolNotFound when phpspy is missing", async () => {
    findExecutableMock.mockReturnValue(undefined);
    await expect(runPhpSpy(42)).rejects.toMatchObject({
      code: PerfErrorCode.ToolNotFound,
      message: "Executable 'phpspy' was not found",
    });
  });

  it("maps permission failures to PermissionDenied", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/phpspy");
    runnerRunMock.mockResolvedValue(
      result({ exitCode: 1, stderr: "ptrace: Operation not permitted" }),
    );
    await expect(runPhpSpy(42)).rejects.toMatchObject({
      code: PerfErrorCode.PermissionDenied,
      message: "phpspy failed: ptrace: Operation not permitted",
      suggestions: expect.arrayContaining([
        "Run with sudo or grant CAP_SYS_PTRACE to the phpspy process.",
      ]),
    });
  });

  it("maps other failures to AttachFailed", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/phpspy");
    runnerRunMock.mockResolvedValue(result({ exitCode: 1, stderr: "not a php process" }));
    await expect(runPhpSpy(42)).rejects.toMatchObject({
      code: PerfErrorCode.AttachFailed,
      suggestions: ["Verify the target PID and that it is a PHP-FPM worker."],
    });
  });

  it("builds args from duration and rate options", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/phpspy");
    runnerRunMock.mockResolvedValue(result({ stdout: "main;a 1\n\nignored\nmain;b 2" }));
    const outcome = await runPhpSpy(42, { durationMs: 2500, rate: 100 });
    expect(runnerRunMock).toHaveBeenCalledWith(
      "/usr/bin/phpspy",
      ["-p", "42", "-d", "3", "-r", "100"],
      expect.objectContaining({ timeout: 32500 }),
    );
    expect(outcome.foldedStacks).toEqual(["main;a 1", "main;b 2"]);
  });

  it("delegates snapshot to the same sampling path", async () => {
    findExecutableMock.mockReturnValue("/usr/bin/phpspy");
    runnerRunMock.mockResolvedValue(result({ stdout: "main;a 1" }));
    const outcome = await runPhpSpySnapshot(42);
    expect(outcome.foldedStacks).toEqual(["main;a 1"]);
  });
});

describe("runXdebug", () => {
  it("rejects empty commands with InvalidInput", async () => {
    await expect(runXdebug([])).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "Xdebug profiling requires a command to wrap",
    });
  });

  it.skipIf(!IS_UNIX)("creates the output dir locally and injects php flags for php binaries", async () => {
    fsMkdirMock.mockResolvedValue(undefined);
    fsReaddirMock.mockResolvedValue(["cachegrind.out.123"]);
    fsStatMock.mockResolvedValue({ mtimeMs: 10 });
    runnerRunMock.mockResolvedValue(result());
    const outcome = await runXdebug(["php8.2", "app.php"], { outputDir: "/tmp/xd" });
    expect(fsMkdirMock).toHaveBeenCalledWith("/tmp/xd", { recursive: true });
    expect(runnerRunMock).toHaveBeenCalledWith(
      "php8.2",
      ["-d", "xdebug.use_compression=0", "app.php"],
      expect.objectContaining({
        env: expect.objectContaining({ XDEBUG_MODE: "profile" }),
        rawArgs: true,
      }),
    );
    expect(outcome.file).toBe("/tmp/xd/cachegrind.out.123");
  });

  it.skipIf(!IS_UNIX)("skips php flags for non-php executables", async () => {
    fsMkdirMock.mockResolvedValue(undefined);
    fsReaddirMock.mockResolvedValue(["cachegrind.out.5"]);
    fsStatMock.mockResolvedValue({ mtimeMs: 5 });
    runnerRunMock.mockResolvedValue(result());
    const outcome = await runXdebug(["./vendor/bin/cover", "test"], { outputDir: "/tmp/xd2" });
    expect(runnerRunMock).toHaveBeenCalledWith("./vendor/bin/cover", ["test"], expect.anything());
    expect(outcome.file).toBe("/tmp/xd2/cachegrind.out.5");
  });

  it("reports CommandFailed on non-zero exit", async () => {
    fsMkdirMock.mockResolvedValue(undefined);
    runnerRunMock.mockResolvedValue(result({ exitCode: 1, stderr: "xdebug missing" }));
    await expect(runXdebug(["php", "app.php"])).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "Xdebug run failed: xdebug missing",
      suggestions: expect.arrayContaining([
        "Enable xdebug.mode=profile and xdebug.output_dir.",
      ]),
    });
  });

  it("reports OutputParseError when no cachegrind file appears", async () => {
    fsMkdirMock.mockResolvedValue(undefined);
    fsReaddirMock.mockResolvedValue([]);
    runnerRunMock.mockResolvedValue(result());
    await expect(runXdebug(["php", "app.php"])).rejects.toMatchObject({
      code: PerfErrorCode.OutputParseError,
      message: "Xdebug did not produce a cachegrind profile",
    });
  });

  it("uses remote shell commands when a runner is injected", async () => {
    const remoteRun = vi.fn(async (executable: string) => {
      if (executable === "sh") return result({ stdout: "cachegrind.out.9\n" });
      return result();
    });
    const outcome = await runXdebug(["php", "app.php"], { runner: { run: remoteRun } as never });
    expect(remoteRun).toHaveBeenCalledWith("sh", ["-c", expect.stringContaining("mkdir -p")]);
    expect(outcome.file).toContain("cachegrind.out.9");
  });
});

describe("runPhpSpx", () => {
  it("rejects empty commands with InvalidInput", async () => {
    await expect(runPhpSpx([])).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "php-spx requires a command to wrap",
    });
  });

  it.skipIf(!IS_UNIX)("runs with SPX env vars and returns the newest report", async () => {
    fsMkdirMock.mockResolvedValue(undefined);
    fsReaddirMock.mockResolvedValue(["spx_0001", "other.txt"]);
    fsStatMock.mockImplementation(async (file: string) => ({
      mtimeMs: String(file).endsWith("spx_0001") ? 20 : 1,
    }));
    runnerRunMock.mockResolvedValue(result());
    const outcome = await runPhpSpx(["php", "app.php"], { outputDir: "/tmp/spx" });
    expect(runnerRunMock).toHaveBeenCalledWith(
      "php",
      ["app.php"],
      expect.objectContaining({
        env: expect.objectContaining({ SPX_ENABLED: "1", SPX_DATA_DIR: "/tmp/spx" }),
      }),
    );
    expect(outcome.file).toBe("/tmp/spx/spx_0001");
  });

  it("reports CommandFailed on non-zero exit", async () => {
    fsMkdirMock.mockResolvedValue(undefined);
    runnerRunMock.mockResolvedValue(result({ exitCode: 1, stderr: "spx disabled" }));
    await expect(runPhpSpx(["php", "app.php"])).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "php-spx run failed: spx disabled",
    });
  });

  it("reports OutputParseError when no report is produced", async () => {
    fsMkdirMock.mockResolvedValue(undefined);
    fsReaddirMock.mockResolvedValue([]);
    runnerRunMock.mockResolvedValue(result());
    await expect(runPhpSpx(["php", "app.php"])).rejects.toMatchObject({
      code: PerfErrorCode.OutputParseError,
      message: "php-spx did not produce a report",
    });
  });
});

describe("runXhprof", () => {
  it("rejects empty commands with InvalidInput", async () => {
    await expect(runXhprof([])).rejects.toMatchObject({
      code: PerfErrorCode.InvalidInput,
      message: "XHProf requires a command to wrap",
    });
  });

  it("runs with XHPROF env vars and returns the output file", async () => {
    runnerRunMock.mockResolvedValue(result());
    const outcome = await runXhprof(["php", "app.php"], { outputFile: "/tmp/xh.json" });
    expect(runnerRunMock).toHaveBeenCalledWith(
      "php",
      ["app.php"],
      expect.objectContaining({
        env: expect.objectContaining({ XHPROF_ENABLED: "1", XHPROF_OUTPUT: "/tmp/xh.json" }),
      }),
    );
    expect(outcome).toEqual({ file: "/tmp/xh.json" });
  });

  it("reports CommandFailed on non-zero exit", async () => {
    runnerRunMock.mockResolvedValue(result({ exitCode: 1, stderr: "tideways missing" }));
    await expect(runXhprof(["php", "app.php"])).rejects.toMatchObject({
      code: PerfErrorCode.CommandFailed,
      message: "XHProf run failed: tideways missing",
      suggestions: ["Install the XHProf or Tideways extension."],
    });
  });
});
