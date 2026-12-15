/**
 * Platform tool parser fixtures
 *
 * Covers node.heap.diff, dotnet.gcdump.diff, dotnet.bench,
 * native.gprof, native.perf.sched and native.eu-stack/pstack parsers
 * with normal output plus drift/empty rejection classes derived from
 * each grammar.
 */

import { describe, expect, it } from "vitest";
import { parseHeapSnapshot } from "../node/heap-snapshot.js";
import { parseGcdumpFile } from "../dotnet/gcdump.js";
import { parseBenchmarkDotNetJson } from "../dotnet/benchmarkdotnet.js";
import { parseGprofFlat } from "../native/gprof.js";
import { parsePerfSchedReport } from "../native/perf-sched.js";
import { parseNativeStackDump } from "../native/stack-dump.js";

describe("V8 heap snapshot parser", () => {
  function buildSnapshot(): string {
    const fields = ["type", "name", "id", "self_size", "edge_count"];
    const nodeTypes = [
      ["hidden", "array", "string", "object", "synthetic", "internal"],
    ];
    // (type, name, id, self_size, edge_count) per node
    const nodes: number[] = [];
    const push = (
      type: number,
      name: number,
      selfSize: number,
    ): void => {
      nodes.push(type, name, 1, selfSize, 0);
    };
    push(3, 0, 4096); // object named strings[0]
    push(3, 1, 512); // object named strings[1]
    push(4, 2, 128); // synthetic node -> skipped
    push(5, 3, 64); // internal node -> skipped
    return JSON.stringify({
      snapshot: { meta: { node_fields: fields, node_types: nodeTypes } },
      nodes,
      strings: ["App.Customer", "App.Order", "[synthetic]", "[internal]"],
    });
  }

  it("aggregates self_size per constructor and skips synthetic nodes", () => {
    const histogram = parseHeapSnapshot(buildSnapshot(), { file: "snap.heapsnapshot" });
    expect(histogram.rows[0]).toMatchObject({ className: "App.Customer", instances: 1, bytes: 4096 });
    expect(histogram.rows).toHaveLength(2);
    expect(histogram.totalBytes).toBe(4096 + 512);
    expect(histogram.totalInstances).toBe(2);
  });

  it("rejects empty input", () => {
    expect(() => parseHeapSnapshot("", { file: "empty" })).toThrow(/empty/);
  });

  it("rejects invalid JSON", () => {
    expect(() => parseHeapSnapshot("{oops")).toThrow(/Failed to parse/);
  });

  it("rejects documents missing meta or strings", () => {
    expect(() => parseHeapSnapshot(JSON.stringify({ snapshot: {} }))).toThrow(
      /missing snapshot meta, nodes or strings/,
    );
  });

  it("rejects truncated node arrays", () => {
    const doc = JSON.parse(buildSnapshot()) as { nodes: number[] };
    doc.nodes = doc.nodes.slice(0, 3);
    expect(() => parseHeapSnapshot(JSON.stringify(doc))).toThrow(/field stride/);
  });

  it("rejects snapshots with only synthetic nodes", () => {
    const doc = JSON.parse(buildSnapshot()) as { nodes: number[] };
    doc.nodes = [4, 2, 1, 128, 0];
    expect(() => parseHeapSnapshot(JSON.stringify(doc))).toThrow(/No heap objects/);
  });
});

describe("dotnet gcdump parser", () => {
  it("aggregates object sizes per type", () => {
    const text = JSON.stringify({
      Version: 3,
      TypeNames: ["System.String", "App.Customer"],
      Objects: [
        { Type: 0, Size: 256 },
        { Type: 0, Size: 128 },
        { Type: 1, Size: 4096 },
        { Type: 2, Size: 999 }, // out of range -> skipped
        { Type: 0, Size: 0 }, // zero size -> skipped
      ],
    });
    const histogram = parseGcdumpFile(text, { file: "a.gcdump" });
    expect(histogram.rows[0]).toMatchObject({ className: "App.Customer", bytes: 4096 });
    expect(histogram.rows[1]).toMatchObject({
      className: "System.String",
      instances: 2,
      bytes: 384,
    });
  });

  it("rejects empty input", () => {
    expect(() => parseGcdumpFile("", { file: "empty.gcdump" })).toThrow(/empty/);
  });

  it("rejects non-JSON gcdump files", () => {
    expect(() => parseGcdumpFile("GC Dump binary")).toThrow(/Failed to parse/);
  });

  it("rejects documents without TypeNames or Objects", () => {
    expect(() => parseGcdumpFile(JSON.stringify({ Version: 3 }))).toThrow(
      /missing TypeNames or Objects/,
    );
    expect(() => parseGcdumpFile(JSON.stringify({ TypeNames: [], Objects: [] }))).toThrow(
      /missing TypeNames or Objects/,
    );
  });

  it("rejects empty heaps", () => {
    const text = JSON.stringify({ TypeNames: ["A"], Objects: [] });
    expect(() => parseGcdumpFile(text)).toThrow(/No live objects/);
  });
});

describe("BenchmarkDotNet parser", () => {
  it("parses the Benchmarks object shape", () => {
    const text = JSON.stringify({
      Benchmarks: [
        {
          FullName: "Bench.Foo.Run",
          Mean: 42.5,
          StdDev: 1.5,
          Allocated: 2048,
        },
      ],
    });
    const result = parseBenchmarkDotNetJson(text);
    expect(result.tool).toBe("benchmarkdotnet");
    expect(result.runtime).toBe("dotnet");
    expect(result.benchmarks[0]?.name).toBe("Bench.Foo.Run");
    expect(result.benchmarks[0]?.metrics[0]).toMatchObject({ name: "score", value: 42.5, unit: "ns" });
    expect(result.benchmarks[0]?.metrics[1]).toMatchObject({ name: "scoreError", value: 1.5 });
    expect(result.benchmarks[0]?.metrics[2]).toMatchObject({ name: "B/op", value: 2048 });
  });

  it("parses the Statistics nested shape and bare arrays", () => {
    const arrayText = JSON.stringify([
      { Method: "Run", Statistics: { Mean: 10, StandardDeviation: 2 } },
    ]);
    const result = parseBenchmarkDotNetJson(arrayText);
    expect(result.benchmarks[0]?.name).toBe("Run");
    expect(result.benchmarks[0]?.metrics).toEqual([
      { name: "score", value: 10, unit: "ns" },
      { name: "scoreError", value: 2, unit: "ns" },
    ]);
  });

  it("rejects empty input", () => {
    expect(() => parseBenchmarkDotNetJson("")).toThrow(/empty/);
  });

  it("rejects invalid JSON and documents without entries", () => {
    expect(() => parseBenchmarkDotNetJson("{nope")).toThrow(/Failed to parse/);
    expect(() => parseBenchmarkDotNetJson("{}")).toThrow(/No benchmark entries/);
    expect(() => parseBenchmarkDotNetJson(JSON.stringify({ Benchmarks: [{ Method: "NoTiming" }] }))).toThrow(
      /with timing data/,
    );
  });
});

describe("gprof flat-profile parser", () => {
  const REPORT = [
    "Flat profile:",
    "",
    "Each sample counts as 0.01 seconds.",
    "  %   cumulative   self              self     total",
    " time   seconds   seconds    calls  Ts/call  Ts/call  name",
    "  70.00      7.00     7.00     1000     7.00     7.00  main.work [7]",
    "  20.00      9.00     2.00     100      20.00    20.00  lib.parse [3]",
    "  10.00     10.00     1.00        0     1.00     1.00  helper.io [4]",
  ].join("\n");

  it("aggregates flat rows into a CallProfile", () => {
    const profile = parseGprofFlat(REPORT, { file: "gprof.txt" });
    expect(profile.tool).toBe("gprof");
    expect(profile.functions[0]).toMatchObject({
      function: "main.work",
      selfMs: 7000,
      calls: 1000,
    });
    expect(profile.functions).toHaveLength(3);
  });

  it("rejects empty input", () => {
    expect(() => parseGprofFlat("", { file: "empty" })).toThrow(/empty/);
  });

  it("rejects documents without flat rows", () => {
    expect(() => parseGprofFlat("call graph only\nindex % time self")).toThrow(
      /No flat-profile rows/,
    );
  });
});

describe("perf sched report parser", () => {
  const REPORT = [
    "-------------------------------------------------------------------------------------------",
    "  Task                  |   Runtime ms  |  Switches |  Migrations | Avg delay ms | Max delay ms |",
    "-------------------------------------------------------------------------------------------",
    "  app.server (3421)     |     120.500   |       300 |           3 |        1.250 |       9.500 |",
    "  kworker/0:1           |      50.000   |        50 |           0 |        0.100 |       1.000 |",
    "                        |               |           |             |              |             |",
  ].join("\n");

  it("aggregates per-task scheduler rows", () => {
    const analysis = parsePerfSchedReport(REPORT, { durationMs: 5000 });
    expect(analysis.tool).toBe("perf");
    expect(analysis.durationMs).toBe(5000);
    expect(analysis.tasks[0]).toMatchObject({
      task: "app.server (3421)",
      runtimeMs: 120.5,
      switches: 300,
      migrations: 3,
      avgDelayMs: 1.25,
      maxDelayMs: 9.5,
    });
    expect(analysis.tasks).toHaveLength(2);
  });

  it("rejects empty output", () => {
    expect(() => parsePerfSchedReport("", { file: "empty" })).toThrow(/empty/);
  });

  it("rejects reports without scheduler rows", () => {
    expect(() => parsePerfSchedReport("no data")).toThrow(/No scheduler rows/);
  });
});

describe("native stack dump parser (eu-stack / pstack)", () => {
  const EU = [
    "TID 1001:",
    "#0  0x401000 in main (/app/server)",
    "#1  0x402000 in helper (libhelper.so)",
    "",
    "TID 1002:",
    "#0  0x403000 in worker (/app/server)",
  ].join("\n");

  it("parses eu-stack thread blocks", () => {
    const dump = parseNativeStackDump(EU, { tool: "eu-stack" });
    expect(dump.threads).toHaveLength(2);
    expect(dump.threads[0]).toMatchObject({ id: "1001", native: true });
    expect(dump.threads[0]?.frames).toHaveLength(2);
    expect(dump.threads[0]?.frames[0]).toEqual({ line: "0x401000 in main (/app/server)" });
    expect(dump.deadlocks).toEqual([]);
  });

  it("parses pstack thread blocks", () => {
    const PSTACK = [
      "Thread 5 (Thread 0x7f00 (running)):",
      "#0  0x00007f00 in epoll_wait ()",
      "#1  0x00007f01 in event_loop ()",
    ].join("\n");
    const dump = parseNativeStackDump(PSTACK, { tool: "pstack" });
    expect(dump.threads).toHaveLength(1);
    expect(dump.threads[0]?.name).toBe("Thread 0x7f00 (running)");
    expect(dump.threads[0]?.frames).toHaveLength(2);
  });

  it("rejects empty output", () => {
    expect(() => parseNativeStackDump("", { tool: "eu-stack" })).toThrow(/empty/);
  });

  it("rejects output without thread blocks", () => {
    expect(() => parseNativeStackDump("attached to 3421")).toThrow(/No thread blocks/);
  });
});
