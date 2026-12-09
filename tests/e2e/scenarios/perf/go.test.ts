/**
 * Perf Phase 2 E2E: Go pprof toolchain against a live fixture
 *
 * Launches the pprof_program fixture with net/http/pprof enabled and
 * verifies detect / goroutine / cpu / heap through the GoProfiler.
 */

import type { ChildProcess } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { PerfError, PerfErrorCode } from "../../../../src/perf/errors.js";
import { checkGoAvailable } from "../../fixtures/go-launch.js";
import { spawnGrouped, stopTree } from "../../fixtures/process-tree.js";

const FIXTURE_PORT = 16161;
const ENDPOINT = `http://127.0.0.1:${FIXTURE_PORT}/debug/pprof/`;

const FGPROF_PORT = 16272;
const FGPROF_ENDPOINT = `http://127.0.0.1:${FGPROF_PORT}/debug/pprof/`;
const FGPROF_DIR = "tests/e2e/fixtures/go/fgprof";

let proc: ChildProcess | null = null;
let fgprofProc: ChildProcess | null = null;

async function launchPprofFixture(): Promise<ChildProcess> {
  // `go run` supervises the compiled fixture as its own child: spawn
  // grouped so teardown signals the whole tree instead of only the
  // wrapper, which would orphan the fixture.
  const child = spawnGrouped(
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

async function launchFgprofFixture(): Promise<ChildProcess> {
  // Grouped for the same `go run` wrapper reason as above.
  const child = spawnGrouped("go", ["run", ".", `127.0.0.1:${FGPROF_PORT}`], {
    cwd: FGPROF_DIR,
    stdio: "pipe",
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timeout waiting for fgprof fixture")),
      120000,
    );
    child.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("fgprof fixture ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("fgprof fixture ready")) {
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
    await stopTree(proc);
    await stopTree(fgprofProc);
    proc = null;
    fgprofProc = null;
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
    expect(dump.goroutines.length).toBe(dump.total);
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

  it("reports empty block/mutex profiles and missing fgprof explicitly", async ({ skip }) => {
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

    const block = await analyzer.go.block(target, { top: 5 });
    expect(block.kind).toBe("block");
    expect(block.hotSpots).toEqual([]);
    expect(block.totalSamples).toBe("no output");

    const mutex = await analyzer.go.mutex(target, { top: 5 });
    expect(mutex.kind).toBe("mutex");
    expect(mutex.hotSpots).toEqual([]);
    expect(mutex.totalSamples).toBe("no output");

    try {
      await analyzer.goTrace.fgprof(target, { durationMs: 1000 });
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect((error as PerfError).code).toBe(PerfErrorCode.AttachFailed);
      expect((error as PerfError).suggestions).toEqual(
        expect.arrayContaining([expect.stringContaining("fgprof")]),
      );
      return;
    }
    expect.unreachable("expected fgprof PerfError was not thrown");
  }, 90000);

  it("collects fgprof off-CPU profile from an fgprof-enabled target", async ({ skip }) => {
    if (!(await checkGoAvailable())) {
      skip();
      return;
    }
    if (fgprofProc === null) {
      fgprofProc = await launchFgprofFixture();
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 60000 } });
    const target = await analyzer.probe.byEndpoint(FGPROF_ENDPOINT, {
      runtime: "go",
    });
    const profile = await analyzer.goTrace.fgprof(target, {
      durationMs: 2000,
    });
    expect(profile.tool).toBe("fgprof");
    expect(profile.foldedStacks.length).toBeGreaterThan(0);
    expect(profile.hotSpots.length).toBeGreaterThan(0);
    expect(profile.totalOffCpuMs).toBeGreaterThan(0);
    expect(profile.foldedStacks.join("\n")).toContain("runtime.gopark");
    const parked = profile.hotSpots.find(
      (hotSpot) => hotSpot.symbol === "runtime.gopark",
    );
    expect(parked?.waitReason).toBeDefined();
  }, 180000);
});
