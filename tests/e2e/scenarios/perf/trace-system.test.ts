/**
 * Perf Phase 2.5/3 E2E: Go trace, syscalls and system snapshots
 *
 * Covers /debug/pprof/trace fetching, strace summaries and process
 * baselines. Each case skips gracefully when the fixture or tool is
 * unavailable (containers, missing permissions, missing binaries).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { PerfError, PerfErrorCode } from "../../../../src/perf/errors.js";
import { checkGoAvailable } from "../../fixtures/go-launch.js";

const FIXTURE_PORT = 16162;
const ENDPOINT = `http://127.0.0.1:${FIXTURE_PORT}/debug/pprof/`;

let proc: ChildProcess | null = null;
let goAvailable = true;

async function launchPprofFixture(): Promise<ChildProcess> {
  const child = spawn(
    "go",
    ["run", "tests/e2e/fixtures/go/pprof_program.go", `127.0.0.1:${FIXTURE_PORT}`],
    { stdio: "pipe" },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for pprof fixture")), 30000);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("pprof fixture ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  return child;
}

describe("Perf Phase 2.5/3 trace and system toolchain", () => {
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

  it("fetches a Go execution trace", async ({ skip }) => {
    goAvailable = await checkGoAvailable();
    if (!goAvailable) {
      skip();
      return;
    }
    try {
      proc = await launchPprofFixture();
    } catch (error) {
      console.log(`Go fixture unavailable, skipping: ${(error as Error).message}`);
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.byEndpoint(ENDPOINT, { runtime: "go" });
    const summary = await analyzer.goTrace.trace(target, { durationMs: 3000 });
    expect(summary.file.length).toBeGreaterThan(0);
  });

  it("snapshots the current process baseline and system", async () => {
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(process.pid);
    const baseline = await analyzer.system.snapshot(target);
    expect(baseline.pid).toBe(process.pid);
    expect(baseline.rssBytes).toBeGreaterThan(0);
    const system = await analyzer.system.system();
    expect(system.memTotalBytes).toBeGreaterThan(0);
    const io = await analyzer.system.io(target, { durationMs: 500, includeSyscalls: false });
    expect(io.durationMs).toBeGreaterThanOrEqual(500);
  });

  it("skips strace summary without permissions", async () => {
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(process.pid);
    try {
      const summary = await analyzer.syscall.summary(target, { durationMs: 500 });
      expect(summary.totalCalls).toBeGreaterThanOrEqual(0);
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect([PerfErrorCode.PermissionDenied, PerfErrorCode.AttachFailed]).toContain(
        (error as PerfError).code,
      );
    }
  });

  it("skips perf stat without privileges", async () => {
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(process.pid);
    try {
      const stat = await analyzer.cpu.stat(target, { durationMs: 1000 });
      expect(stat.events.length).toBeGreaterThan(0);
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect(
        [PerfErrorCode.PermissionDenied, PerfErrorCode.ToolNotFound, PerfErrorCode.CommandFailed].includes(
          (error as PerfError).code,
        ),
      ).toBe(true);
    }
  });
});
