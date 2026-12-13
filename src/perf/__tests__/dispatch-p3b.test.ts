/**
 * P1-3b dispatcher tests
 *
 * Covers the target-free language capabilities added in the second
 * language batch: python.memray, python.tracemalloc, php.trace,
 * jvm.jmh and jvm.jfr.events.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchPerfCapability, capabilityNeedsTarget } from "../dispatch.js";
import type { PerfAnalyzer } from "../analysis/analyzer.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "perf-p3b-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const MEMRAY_JSON = JSON.stringify({
  flamegraph: [{ name: "root", children: [{ name: "app.py:5", value: 100 }] }],
});

describe("P1-3b target-free capabilities", () => {
  it("marks the second language batch target-free", () => {
    for (const name of [
      "python.memray",
      "python.tracemalloc",
      "php.trace",
      "jvm.jmh",
      "jvm.jfr.events",
    ]) {
      expect(capabilityNeedsTarget(name), name).toBe(false);
    }
  });

  it("parses an existing memray JSON file", async () => {
    const dir = await tempDir();
    const file = join(dir, "memray.json");
    await writeFile(file, MEMRAY_JSON, "utf8");
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(analyzer, "python.memray", undefined, {
      file,
    })) as { tool: string; peakBytes: number };
    expect(result).toMatchObject({ tool: "memray", peakBytes: 100 });
  });

  it("routes python.memray through the profiler when a command is supplied", async () => {
    const memray = vi.fn(async () => ({ tool: "memray", peakBytes: 0, topAllocs: [], timeline: [] }));
    const analyzer = { config: {}, python: { memray } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "python.memray", undefined, {
      command: ["python", "app.py"],
      out: "/tmp/memray.json",
    });
    expect(memray).toHaveBeenCalledWith(["python", "app.py"], { outputFile: "/tmp/memray.json" });
  });

  it("routes python.tracemalloc through the profiler", async () => {
    const tracemalloc = vi.fn(async () => ({ totalSizeBytes: 1, peakBytes: 2, topAllocs: [] }));
    const analyzer = { config: {}, python: { tracemalloc } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "python.tracemalloc", undefined, {
      command: ["python", "app.py"],
    });
    expect(tracemalloc).toHaveBeenCalledWith(["python", "app.py"]);
    await expect(
      dispatchPerfCapability(analyzer, "python.tracemalloc", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });

  it("routes php.trace through the profiler with the output directory", async () => {
    const trace = vi.fn(async () => ({ tool: "xdebug-trace", functions: [] }));
    const analyzer = { config: {}, php: { trace } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "php.trace", undefined, {
      command: ["php", "app.php"],
      out: "/tmp/trace",
    });
    expect(trace).toHaveBeenCalledWith(["php", "app.php"], { outputDir: "/tmp/trace" });
    await expect(
      dispatchPerfCapability(analyzer, "php.trace", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });

  it("parses an existing JMH result file", async () => {
    const dir = await tempDir();
    const file = join(dir, "jmh.json");
    await writeFile(
      file,
      JSON.stringify([{ benchmark: "B.test", primaryMetric: { score: 9, scoreUnit: "ops/s" } }]),
      "utf8",
    );
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(analyzer, "jvm.jmh", undefined, {
      file,
    })) as { tool: string; benchmarks: Array<{ name: string }> };
    expect(result.tool).toBe("jmh");
    expect(result.benchmarks[0]?.name).toBe("B.test");
  });

  it("runs the JMH command through the profiler", async () => {
    const jmh = vi.fn(async () => ({ tool: "jmh", runtime: "jvm", benchmarks: [] }));
    const analyzer = { config: {}, jvm: { jmh } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "jvm.jmh", undefined, {
      command: ["java", "-jar", "benchmarks.jar"],
    });
    expect(jmh).toHaveBeenCalledWith(["java", "-jar", "benchmarks.jar"]);
    await expect(
      dispatchPerfCapability(analyzer, "jvm.jmh", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });

  it("parses an existing .jfr file for event aggregation", async () => {
    const jfrEvents = vi.fn(async () => ({
      file: "recording.jfr",
      durationMs: 0,
      allocations: { totalBytes: 0, events: 0, topSites: [] },
      socketIo: { readBytes: 0, writeBytes: 0, events: 0, top: [] },
      locks: { events: 0, totalWaitMs: 0, top: [] },
      exceptions: [],
    }));
    const analyzer = { config: {}, jvm: { jfrEvents } } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(analyzer, "jvm.jfr.events", undefined, {
      file: "recording.jfr",
    })) as { file: string };
    expect(result.file).toBe("recording.jfr");
    expect(jfrEvents).toHaveBeenCalledWith("recording.jfr");
  });

  it("rejects jvm.jfr.events without a file or target", async () => {
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    await expect(
      dispatchPerfCapability(analyzer, "jvm.jfr.events", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_target" });
  });
});
