/**
 * Perf Phase 2 E2E: Go pprof toolchain against a live fixture
 *
 * Launches the pprof_program fixture with net/http/pprof enabled and
 * verifies detect / goroutine / cpu / heap through the GoProfiler.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { checkGoAvailable } from "../../fixtures/go-launch.js";

const FIXTURE_PORT = 16161;
const ENDPOINT = `http://127.0.0.1:${FIXTURE_PORT}/debug/pprof/`;

let proc: ChildProcess | null = null;

async function launchPprofFixture(): Promise<ChildProcess> {
  const child = spawn(
    "go",
    [
      "run",
      "tests/e2e/fixtures/go/pprof_program.go",
      `127.0.0.1:${FIXTURE_PORT}`,
    ],
    { stdio: "pipe" },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timeout waiting for pprof fixture")),
      30000,
    );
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
  // Give the HTTP server a moment to bind
  await new Promise((resolve) => setTimeout(resolve, 1000));
  return child;
}

describe("Perf Phase 2 Go toolchain", () => {
  afterAll(async () => {
    if (proc !== null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore
      }
      proc = null;
    }
  });

  it("detects the pprof endpoint and dumps goroutines", async ({ skip }) => {
    if (!(await checkGoAvailable())) {
      console.log("Go is not available, skipping Go perf E2E");
      skip();
      return;
    }
    proc = await launchPprofFixture();
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.byEndpoint(ENDPOINT, {
      runtime: "go",
    });
    expect(target.runtime).toBe("go");
    expect(target.pprofEndpoint).toBe(ENDPOINT);

    const detected = await analyzer.go.detect(target);
    expect(detected.enabled).toBe(true);
    expect(detected.profiles).toContain("goroutine");

    const dump = await analyzer.go.goroutine(target);
    expect(dump.total).toBeGreaterThan(0);
    expect(dump.goroutines.length).toBeGreaterThan(0);
  }, 60000);

  it("collects cpu and heap profiles", async ({ skip }) => {
    if (!(await checkGoAvailable())) {
      skip();
      return;
    }
    if (proc === null) {
      proc = await launchPprofFixture();
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 60000 } });
    const target = await analyzer.probe.byEndpoint(ENDPOINT, {
      runtime: "go",
    });
    const cpu = await analyzer.go.cpu(target, {
      durationMs: 2000,
      top: 5,
    });
    expect(cpu.kind).toBe("cpu");
    expect(cpu.hotSpots.length).toBeGreaterThan(0);

    const heap = await analyzer.go.heap(target, { top: 5 });
    expect(heap.kind).toBe("heap");
    expect(heap.hotSpots.length).toBeGreaterThan(0);
  }, 90000);
});
