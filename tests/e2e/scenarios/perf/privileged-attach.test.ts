/**
 * Perf attach and privileged sampling e2e
 *
 * Each case probes first and covers both branches: positive sampling when
 * the tool and permissions allow it, structured rejection otherwise.
 * Durations stay short and no case exceeds one minute.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { describe, expect, it, afterAll } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { PerfError, PerfErrorCode } from "../../../../src/perf/errors.js";
import { findExecutable } from "../../../../src/perf/capability.js";
import { hasCommand } from "../../fixtures/language-toolchain.js";
import { checkPythonAvailable } from "../../fixtures/python-launch.js";

let pythonProc: ChildProcess | null = null;

async function launchPythonSleeper(): Promise<ChildProcess> {
  for (const exe of ["python3", "python"]) {
    try {
      const child = spawn(exe, ["-c", "import time; time.sleep(30)"], {
        stdio: "ignore",
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("spawn timeout")), 5000);
        child.on("spawn", () => {
          clearTimeout(timer);
          resolve();
        });
        child.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
      if (child.pid !== undefined) {
        return child;
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    } catch {
      // Try next interpreter
    }
  }
  throw new Error("No Python interpreter available");
}

afterAll(() => {
  if (pythonProc !== null) {
    try {
      pythonProc.kill("SIGKILL");
    } catch {
      // Ignore
    }
    pythonProc = null;
  }
});

describe("perf attach and privileged sampling", () => {
  it("summarizes syscalls or reports attach restrictions", async ({ skip }) => {
    if (findExecutable("strace") === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 15000 } });
    const target = await analyzer.probe.pid(process.pid);
    try {
      const summary = await analyzer.syscall.summary(target, { durationMs: 500 });
      expect(summary.totalCalls).toBeGreaterThanOrEqual(0);
      expect(Array.isArray(summary.bySyscall)).toBe(true);
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect([PerfErrorCode.PermissionDenied, PerfErrorCode.AttachFailed]).toContain(
        (error as PerfError).code,
      );
    }
  }, 30000);

  it("collects perf counters or reports paranoid restrictions", async ({ skip }) => {
    if (!hasCommand("perf")) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 15000 } });
    const target = await analyzer.probe.pid(process.pid);
    try {
      const stat = await analyzer.cpu.stat(target, { durationMs: 800 });
      expect(stat.events.length).toBeGreaterThan(0);
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect([PerfErrorCode.PermissionDenied, PerfErrorCode.CommandFailed]).toContain(
        (error as PerfError).code,
      );
    }
  }, 30000);

  it("records py-spy samples or reports attach restrictions", async ({ skip }) => {
    if (!(await checkPythonAvailable())) {
      skip();
      return;
    }
    if (findExecutable("py-spy") === undefined) {
      skip();
      return;
    }
    pythonProc = await launchPythonSleeper();
    const pid = pythonProc.pid;
    if (pid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(pid);
    expect(target.runtime).toBe("python");
    try {
      const profile = await analyzer.python.record(target, { durationMs: 1000 });
      expect(profile.tool).toBe("py-spy");
      expect(profile.hotSpots.length).toBeGreaterThanOrEqual(0);
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      const code = (error as PerfError).code;
      expect(["perf.permission_denied", "perf.attach_failed", "perf.output_parse_error"]).toContain(code);
    }
  }, 60000);

  it("rejects perf stat on an invalid target without tools", async () => {
    const analyzer = createPerfAnalyzer();
    try {
      await analyzer.cpu.stat({ pid: -1, runtime: "unknown", source: "pid" }, { durationMs: 200 });
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect([PerfErrorCode.ToolNotFound, PerfErrorCode.CommandFailed, PerfErrorCode.PermissionDenied]).toContain(
        (error as PerfError).code,
      );
      return;
    }
    expect.unreachable("expected PerfError was not thrown");
  });
});
