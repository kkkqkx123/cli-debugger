/**
 * Native profiler capability e2e (real toolchains)
 *
 * Exercises the newly exposed native perf capabilities against real tools:
 *   - native.dhat         (valgrind DHAT)
 *   - native.heaptrack    (graceful tool_not_found when missing)
 *   - syscall.library     (ltrace -c on a live PID)
 *   - native.perf.top     (perf top short window, or graceful degradation)
 *
 * Scenarios skip when a required tool is unavailable, matching the project's
 * "probe first, skip when missing" policy for toolchain e2e suites.
 */

import { describe, it, expect } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createPerfAnalyzer } from "../../../../src/perf/analysis/analyzer.js";
import { dispatchPerfCapability } from "../../../../src/perf/dispatch.js";
import { PerfError } from "../../../../src/perf/errors.js";
import type { CpuProfile, MemoryProfile, SyscallSummary } from "../../../../src/perf/types/index.js";
import type { PerfTarget } from "../../../../src/perf/types/index.js";

const FIXTURE_DIR = path.join(__dirname, "../../fixtures/native");

function hasTool(name: string): boolean {
  const result = spawnSync("which", [name], { encoding: "utf8" });
  return !result.error && result.status === 0;
}

function compileFixture(sourceName: string, outputName: string): string | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-native-e2e-"));
  const binary = path.join(dir, outputName);
  const result = spawnSync(
    "gcc",
    ["-g", "-O0", "-o", binary, path.join(FIXTURE_DIR, sourceName)],
    { encoding: "utf8", timeout: 120000 },
  );
  if (result.status !== 0) {
    return null;
  }
  return binary;
}

describe("Native profiler capabilities (real toolchain)", () => {
  it("collects a DHAT allocation profile with valgrind", async () => {
    if (!hasTool("valgrind")) {
      return;
    }
    const binary = compileFixture("alloc_program.c", "alloc_program");
    if (binary === null) {
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { outputDir: os.tmpdir() } });
    const profile = (await dispatchPerfCapability(analyzer, "native.dhat", undefined, {
      command: [binary],
    })) as MemoryProfile;
    expect(profile.tool).toBe("dhat");
    expect(profile.topAllocs.length).toBeGreaterThan(0);
  }, 120000);

  it("reports tool_not_found when heaptrack is unavailable", async () => {
    if (hasTool("heaptrack")) {
      return;
    }
    const analyzer = createPerfAnalyzer();
    await expect(
      dispatchPerfCapability(analyzer, "native.heaptrack", undefined, {
        command: ["./does-not-exist"],
      }),
    ).rejects.toBeInstanceOf(PerfError);
  });

  it("collects an ltrace library-call summary for a live process", async () => {
    if (!hasTool("ltrace")) {
      return;
    }
    const binary = compileFixture("busy_program.c", "busy_program");
    if (binary === null) {
      return;
    }
    const child = spawn(binary, [], { stdio: "ignore" });
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      const analyzer = createPerfAnalyzer();
      const target: PerfTarget = { pid: child.pid ?? 0, runtime: "native", source: "pid" };
      try {
        const summary = (await dispatchPerfCapability(analyzer, "syscall.library", target, {
          durationMs: 1500,
        })) as SyscallSummary;
        expect(summary.tool).toBe("ltrace");
      } catch (error) {
        // ptrace may be restricted in some sandboxes; the path must still
        // degrade with a structured PerfError rather than crash.
        expect(error).toBeInstanceOf(PerfError);
      }
    } finally {
      child.kill("SIGKILL");
    }
  }, 60000);

  it("samples perf top or degrades with a structured error", async () => {
    if (!hasTool("perf")) {
      return;
    }
    const analyzer = createPerfAnalyzer();
    const target: PerfTarget = { pid: process.pid, runtime: "native", source: "pid" };
    try {
      const profile = (await dispatchPerfCapability(analyzer, "native.perf.top", target, {
        durationMs: 800,
      })) as CpuProfile;
      expect(profile.sampleCount).toBeGreaterThan(0);
    } catch (error) {
      // perf_event_paranoid / CAP_PERFMON may forbid sampling in containers.
      expect(error).toBeInstanceOf(PerfError);
    }
  }, 60000);
});
