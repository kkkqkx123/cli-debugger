/**
 * Baseline tool dispatcher tests
 *
 * Targets target-free capabilities that read local files or accept a
 * wrapped command, plus the injected profiler methods for Go/Node/Ruby.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchPerfCapability, capabilityNeedsTarget } from "../dispatch.js";
import type { PerfAnalyzer } from "../analysis/analyzer.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "perf-baseline-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const BENCH_BASE = JSON.stringify({
  tool: "benchstat",
  runtime: "go",
  benchmarks: [{ name: "BenchmarkFoo", metrics: [{ name: "ns/op", value: 100 }] }],
});

const BENCH_CURRENT = JSON.stringify({
  runtime: "go",
  benchmarks: [{ name: "BenchmarkFoo", metrics: [{ name: "ns/op", value: 150 }] }],
});

describe("Baseline target-free capabilities", () => {
  it("marks file-based and launch-based capabilities target-free", () => {
    for (const name of [
      "benchmark.compare",
      "profile.diff",
      "symbolize",
      "go.benchstat",
      "node.prof",
      "ruby.callgrind",
    ]) {
      expect(capabilityNeedsTarget(name), name).toBe(false);
    }
  });

  it("compares two benchmark files", async () => {
    const dir = await tempDir();
    const baseline = join(dir, "baseline.json");
    const current = join(dir, "current.json");
    await writeFile(baseline, BENCH_BASE, "utf8");
    await writeFile(current, BENCH_CURRENT, "utf8");
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(analyzer, "benchmark.compare", undefined, {
      baselineFile: baseline,
      file: current,
    })) as { comparison?: Array<{ name: string; deltaPercent: number; verdict: string }> };
    expect(result.comparison?.[0]).toMatchObject({
      name: "BenchmarkFoo",
      deltaPercent: 50,
      verdict: "slower",
    });
  });

  it("rejects a missing benchmark file", async () => {
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    await expect(
      dispatchPerfCapability(analyzer, "benchmark.compare", undefined, {
        baselineFile: "/nonexistent/baseline.json",
        file: "/nonexistent/current.json",
      }),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });

  it("diffs two folded-stack files", async () => {
    const dir = await tempDir();
    const baseline = join(dir, "baseline.folded");
    const current = join(dir, "current.folded");
    await writeFile(baseline, "main;foo 60\nmain;bar 40", "utf8");
    await writeFile(current, "main;foo 90\nmain;bar 10", "utf8");
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(analyzer, "profile.diff", undefined, {
      baselineFile: baseline,
      file: current,
    })) as { changed?: Array<{ symbol: string; deltaPercent: number }> };
    expect(result.changed?.some((entry) => entry.symbol === "foo")).toBe(true);
  });

  it("routes symbolize through the native pipeline", async () => {
    const dir = await tempDir();
    const folded = join(dir, "cpu.folded");
    await writeFile(folded, "main;0x400123 10\nmain;0x400456 30", "utf8");
    const symbolizeProfile = vi.fn(async () => ({
      profile: { tool: "perf", durationMs: 0, sampleCount: 40, foldedStacks: [], hotSpots: [] },
      symbolization: { enabled: true },
    }));
    const analyzer = { config: {}, native: { symbolizeProfile } } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(analyzer, "symbolize", undefined, {
      folded,
      binary: "/tmp/app",
    })) as { symbolization: { enabled: boolean } };
    expect(result.symbolization.enabled).toBe(true);
    expect(symbolizeProfile).toHaveBeenCalledWith(
      expect.objectContaining({ sampleCount: 40 }),
      undefined,
      expect.objectContaining({ binary: "/tmp/app" }),
    );
  });

  it("dispatches go.benchstat package defaults", async () => {
    const benchStat = vi.fn(async () => ({ tool: "go-bench", runtime: "go", benchmarks: [] }));
    const analyzer = { config: {}, goTrace: { benchStat } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "go.benchstat", undefined, { benchTime: "5s" });
    expect(benchStat).toHaveBeenCalledWith(["./..."], { benchTime: "5s" });
  });

  it("parses an existing node --prof-process file", async () => {
    const parseProfProcess = vi.fn(async () => ({ tool: "node-cpuprof" }));
    const analyzer = { config: {}, node: { parseProfProcess } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "node.prof", undefined, { file: "/tmp/prof.txt" });
    expect(parseProfProcess).toHaveBeenCalledWith("/tmp/prof.txt");
  });

  it("runs node --prof when only a command is supplied", async () => {
    const profProcess = vi.fn(async () => ({ tool: "node-cpuprof" }));
    const analyzer = { config: {}, node: { profProcess } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "node.prof", undefined, { command: ["app.js"] });
    expect(profProcess).toHaveBeenCalledWith(["app.js"]);
  });

  it("routes ruby.callgrind through ruby-prof", async () => {
    const callgrind = vi.fn(async () => ({ tool: "ruby-prof", functions: [] }));
    const analyzer = { config: {}, ruby: { callgrind } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "ruby.callgrind", undefined, {
      command: ["ruby", "app.rb"],
      out: "/tmp/callgrind.out",
    });
    expect(callgrind).toHaveBeenCalledWith(["ruby", "app.rb"], {
      outputFile: "/tmp/callgrind.out",
    });
  });
});