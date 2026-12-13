/**
 * P1-4 dispatcher tests
 *
 * Covers the .NET, Go/Node diff, native and bcc/bpftrace capabilities
 * added in the platform-tool batch: target-free file paths, dispatch
 * routing into the profiler facades, and negative paths.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchPerfCapability, capabilityNeedsTarget } from "../dispatch.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { PerfAnalyzer } from "../analysis/analyzer.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "perf-p4-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const TOP_TEXT = [
  "File: main",
  "Type: cpu",
  "Duration: 5.00s, Total samples = 100",
  "Showing nodes accounting for 100, 100.00% of 100 total",
  "      flat  flat%   sum%        cum   cum%",
  "     5.00s 50.00% 50.00%     8.00s 80.00%  main.work",
  "     3.00s 30.00% 80.00%     2.00s 20.00%  lib.parse",
];

describe("P1-4 target-free capabilities", () => {
  it("marks the platform-tool batch target-free", () => {
    for (const name of [
      "go.pprof.diff",
      "node.heap.diff",
      "dotnet.bench",
      "dotnet.gcdump.diff",
      "dotnet.sos",
      "dotnet.trace.providers",
      "native.gprof",
    ]) {
      expect(capabilityNeedsTarget(name), name).toBe(false);
    }
  });

  it("keeps sampling and tracing capabilities target-bound", () => {
    for (const name of [
      "native.perf.mem",
      "native.perf.sched",
      "native.eu-stack",
      "native.pstack",
      "native.bpftrace",
      "native.bcc",
    ]) {
      expect(capabilityNeedsTarget(name), name).toBe(true);
    }
  });

  it("diffs two pprof -top reports", async () => {
    const dir = await tempDir();
    const baseline = join(dir, "base.top");
    const current = join(dir, "current.top");
    await writeFile(baseline, TOP_TEXT.join("\n"), "utf8");
    await writeFile(
      current,
      TOP_TEXT.join("\n").replace("5.00s 50.00%", "8.00s 80.00%"),
      "utf8",
    );
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(analyzer, "go.pprof.diff", undefined, {
      baselineFile: baseline,
      file: current,
    })) as { changed?: Array<{ symbol: string; deltaPercent: number }> };
    expect(result.changed?.some((entry) => entry.symbol === "main.work")).toBe(true);
  });

  it("rejects go.pprof.diff without files", async () => {
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    await expect(
      dispatchPerfCapability(analyzer, "go.pprof.diff", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });

  it("diffs two heap snapshots", async () => {
    const dir = await tempDir();
    const fields = ["type", "name", "id", "self_size", "edge_count"];
    const meta = { snapshot: { meta: { node_fields: fields, node_types: [["hidden", "array", "string", "object", "synthetic", "internal"]] } }, strings: ["App.Customer"] };
    const baselineFile = join(dir, "base.heapsnapshot");
    const currentFile = join(dir, "current.heapsnapshot");
    // baseline: one 2 MiB object; current: two 2 MiB objects so the
    // delta (2 MiB) clears the default 1 MiB growth threshold.
    await writeFile(
      baselineFile,
      JSON.stringify({ ...meta, nodes: [3, 0, 1, 2097152, 0] }),
      "utf8",
    );
    await writeFile(
      currentFile,
      JSON.stringify({ ...meta, nodes: [3, 0, 1, 2097152, 0, 3, 0, 2, 2097152, 0] }),
      "utf8",
    );
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(analyzer, "node.heap.diff", undefined, {
      baselineFile,
      file: currentFile,
      top: 10,
    })) as { runtime: string; growth: Array<{ className: string; bytesDelta: number }> };
    expect(result.runtime).toBe("js");
    expect(result.growth[0]).toMatchObject({ className: "App.Customer", bytesDelta: 2097152 });
  });

  it("routes dotnet.bench through the profiler facade", async () => {
    const bench = vi.fn(async (options: { file?: string; command?: string[] }) => {
      if (options.file === undefined && options.command === undefined) {
        throw new PerfError(
          PerfErrorCode.InvalidInput,
          "dotnet.bench requires --file or --command",
          [],
        );
      }
      return { tool: "benchmarkdotnet", runtime: "dotnet", benchmarks: [] };
    });
    const analyzer = { config: {}, dotnet: { bench } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "dotnet.bench", undefined, {
      file: "results/Bench.json",
    });
    expect(bench).toHaveBeenCalledWith({ file: "results/Bench.json" });
    await dispatchPerfCapability(analyzer, "dotnet.bench", undefined, {
      command: ["dotnet", "run", "-c", "Release"],
    });
    expect(bench).toHaveBeenCalledWith({ command: ["dotnet", "run", "-c", "Release"] });
    await expect(
      dispatchPerfCapability(analyzer, "dotnet.bench", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });

  it("routes dotnet.sos with consent semantics and a dump file", async () => {
    const sos = vi.fn(async () => ({ file: "dump.dmp", command: "dumpheap -stat", output: "" }));
    const analyzer = { config: {}, dotnet: { sos } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "dotnet.sos", undefined, {
      file: "dump.dmp",
      cmd: "clrstack",
    });
    expect(sos).toHaveBeenCalledWith(undefined, { file: "dump.dmp", cmd: "clrstack" });
    await expect(
      dispatchPerfCapability(analyzer, "dotnet.sos", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });

  it("routes dotnet.trace.providers through the profiler facade", async () => {
    const listTraceProviders = vi.fn(async () => ["cpu-sampling", "gc-verbose"]);
    const analyzer = { config: {}, dotnet: { listTraceProviders } } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(analyzer, "dotnet.trace.providers", undefined, {})) as string[];
    expect(result).toEqual(["cpu-sampling", "gc-verbose"]);
  });

  it("routes native.gprof with a text report file", async () => {
    const dir = await tempDir();
    const file = join(dir, "gprof.txt");
    await writeFile(
      file,
      [
        "Flat profile:",
        " time   seconds   seconds    calls  name",
        "  70.00      7.00     7.00     1000     7.00  main.work [7]",
      ].join("\n"),
      "utf8",
    );
    const gprof = vi.fn(async () => ({ tool: "gprof", functions: [] }));
    const analyzer = { config: {}, native: { gprof } } as unknown as PerfAnalyzer;
    const result = (await dispatchPerfCapability(analyzer, "native.gprof", undefined, {
      file,
      binary: "/tmp/app",
    })) as { tool: string; functions: unknown[] };
    expect(gprof).toHaveBeenCalledWith({ file, binary: "/tmp/app" });
    expect(result.tool).toBe("gprof");
  });

  it("rejects native.gprof without a file", async () => {
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    await expect(
      dispatchPerfCapability(analyzer, "native.gprof", undefined, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });

  it("routes target-bound native capabilities through the profiler facades", async () => {
    const perfMem = vi.fn(async () => ({ tool: "perf", durationMs: 0, sampleCount: 0, foldedStacks: [], hotSpots: [] }));
    const perfSched = vi.fn(async () => ({ tool: "perf", durationMs: 0, tasks: [] }));
    const euStack = vi.fn(async () => ({ timestamp: new Date(), threads: [], deadlocks: [] }));
    const pstack = vi.fn(async () => ({ timestamp: new Date(), threads: [], deadlocks: [] }));
    const bpftrace = vi.fn(async () => ({ script: "BEGIN {}", output: "ok" }));
    const bccTool = vi.fn(async () => ({ tool: "opensnoop", output: "ok" }));
    const analyzer = {
      config: { allowDestructive: true },
      native: { perfMem, perfSched, euStack, pstack, bpftrace, bccTool },
    } as unknown as PerfAnalyzer;
    const target = { pid: 3421, runtime: "native", source: "pid" } as never;
    await dispatchPerfCapability(analyzer, "native.perf.mem", target, { durationMs: 5000 });
    expect(perfMem).toHaveBeenCalledWith(target, { durationMs: 5000 });
    await dispatchPerfCapability(analyzer, "native.perf.sched", target, { durationMs: 3000 });
    expect(perfSched).toHaveBeenCalledWith(target, { durationMs: 3000 });
    await dispatchPerfCapability(analyzer, "native.eu-stack", target, {});
    expect(euStack).toHaveBeenCalledWith(target);
    await dispatchPerfCapability(analyzer, "native.pstack", target, {});
    expect(pstack).toHaveBeenCalledWith(target);
    await dispatchPerfCapability(analyzer, "native.bpftrace", target, { script: "BEGIN {}" });
    expect(bpftrace).toHaveBeenCalledWith(target, { script: "BEGIN {}" });
    await expect(
      dispatchPerfCapability(analyzer, "native.bpftrace", target, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
    await dispatchPerfCapability(analyzer, "native.bcc", target, { tool: "opensnoop", args: ["-x"] });
    expect(bccTool).toHaveBeenCalledWith(target, { tool: "opensnoop", args: ["-x"] });
    await expect(
      dispatchPerfCapability(analyzer, "native.bcc", target, {}),
    ).rejects.toMatchObject({ code: "perf.invalid_input" });
  });
});
