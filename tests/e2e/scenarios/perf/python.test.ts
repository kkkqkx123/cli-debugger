/**
 * Perf Phase 2 E2E: Python toolchain (cProfile always, py-spy gated)
 *
 * cProfile needs no attach privileges and runs everywhere. py-spy attach
 * requires ptrace attach rights for the tracer process: CAP_SYS_PTRACE,
 * ptrace_scope 0, or a descendant target (the tracer must be an ancestor
 * of the target, which a spawned py-spy never is for an arbitrary PID).
 * When unavailable the test asserts the structured
 * PermissionDenied/ToolNotFound error instead of crashing.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { PerfError } from "../../../../src/perf/errors.js";
import { checkPythonAvailable } from "../../fixtures/python-launch.js";

let proc: ChildProcess | null = null;

async function launchPythonSleeper(): Promise<ChildProcess> {
  const candidates = ["python3", "python"];
  for (const exe of candidates) {
    try {
      const child = spawn(exe, ["-c", "import time; time.sleep(30)"], {
        stdio: "pipe",
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("spawn timeout")),
          5000,
        );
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
      child.kill("SIGTERM");
    } catch {
      // Try next interpreter
    }
  }
  throw new Error("No Python interpreter available");
}

describe("Perf Phase 2 Python toolchain", () => {
  afterAll(() => {
    if (proc !== null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore
      }
      proc = null;
    }
  });

  it("runs cProfile and parses the result", async ({ skip }) => {
    if (!(await checkPythonAvailable())) {
      console.log("Python is not available, skipping Python perf E2E");
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 60000 } });
    const profile = await analyzer.python.runCProfile(
      ["-c", "def w():\n s=0\n for i in range(200000): s+=i\nw()"],
      { top: 5 },
    );
    expect(profile.tool).toBe("cProfile");
    expect(profile.hotSpots.length).toBeGreaterThan(0);
  }, 60000);

  it("dumps stacks or surfaces attach restrictions", async ({ skip }) => {
    if (!(await checkPythonAvailable())) {
      skip();
      return;
    }
    proc = await launchPythonSleeper();
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(proc.pid!);
    expect(target.runtime).toBe("python");

    try {
      const traces = await analyzer.python.dump(target);
      expect(traces.length).toBeGreaterThan(0);
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      const code = (error as PerfError).code;
      expect(["perf.permission_denied", "perf.attach_failed"]).toContain(code);
    }
  }, 60000);
});
