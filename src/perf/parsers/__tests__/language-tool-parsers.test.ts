/**
 * Language tool parser fixtures
 *
 * Covers the python.memray, php.trace, jvm.jmh and jvm.jfr.events
 * parsers with normal output plus drift/empty rejection classes derived
 * from each grammar.
 */

import { describe, expect, it } from "vitest";
import { parseMemrayJson } from "../python/memray.js";
import { parseTracemallocSnapshot } from "../python/tracemalloc.js";
import { parseXdebugTrace } from "../php/xdebug-trace.js";
import { parseJmhCsv, parseJmhJson, parseJmhResult } from "../jvm/jmh.js";
import { parseJfrEvents } from "../jvm/jfr-events.js";

describe("memray JSON parser", () => {
  it("aggregates leaf allocations from a flamegraph tree", () => {
    const text = JSON.stringify({
      flamegraph: [
        {
          name: "root",
          value: 100,
          children: [
            { name: "app.py:5", value: 60, count: 6 },
            { name: "lib.py:9", value: 40, count: 4 },
          ],
        },
      ],
    });
    const profile = parseMemrayJson(text, { file: "memray.json" });
    expect(profile.tool).toBe("memray");
    expect(profile.peakBytes).toBe(100);
    expect(profile.topAllocs).toHaveLength(2);
    expect(profile.topAllocs[0]).toMatchObject({ location: "app.py:5", sizeBytes: 60, count: 6 });
    expect(profile.topAllocs[1]).toMatchObject({ location: "lib.py:9", sizeBytes: 40 });
  });

  it("accepts a flat node array without a container key", () => {
    const text = JSON.stringify([{ name: "mod.py:3", size: 25 }]);
    const profile = parseMemrayJson(text);
    expect(profile.topAllocs).toEqual([{ location: "mod.py:3", sizeBytes: 25, count: 1 }]);
    expect(profile.peakBytes).toBe(25);
  });

  it("rejects empty input", () => {
    expect(() => parseMemrayJson("")).toThrow(/empty/);
  });

  it("rejects invalid JSON", () => {
    expect(() => parseMemrayJson("{not json")).toThrow(/Failed to parse/);
  });

  it("rejects documents without allocation nodes", () => {
    expect(() => parseMemrayJson(JSON.stringify({ flamegraph: [] }))).toThrow(
      /No allocation nodes/,
    );
    expect(() => parseMemrayJson(JSON.stringify({ other: 1 }))).toThrow(/No allocation nodes/);
  });
});

describe("tracemalloc snapshot parser", () => {
  const SNAPSHOT = JSON.stringify({
    totalSizeBytes: 8123,
    peakBytes: 9000,
    topAllocs: [{ location: "app.py:10", sizeBytes: 512, count: 4 }],
  });

  it("extracts the last JSON line from wrapper stderr", () => {
    const trace = parseTracemallocSnapshot(`some warning\n${SNAPSHOT}\n`);
    expect(trace).toMatchObject({ totalSizeBytes: 8123, peakBytes: 9000 });
    expect(trace.topAllocs[0]).toMatchObject({ location: "app.py:10", sizeBytes: 512, count: 4 });
  });

  it("rejects output without a JSON line", () => {
    expect(() => parseTracemallocSnapshot("plain text")).toThrow(/no snapshot JSON/);
  });

  it("rejects snapshots without allocation sites", () => {
    const empty = JSON.stringify({ totalSizeBytes: 1, peakBytes: 2, topAllocs: [] });
    expect(() => parseTracemallocSnapshot(empty)).toThrow(/no allocation sites/);
  });

  it("rejects snapshots missing memory fields", () => {
    expect(() => parseTracemallocSnapshot('{"topAllocs":[{"location":"a:1","sizeBytes":1,"count":1}]}')).toThrow(
      /missing totalSizeBytes/,
    );
  });
});

describe("Xdebug trace parser", () => {
  // File format 2: level, entry, time, memory, name...
  const FORMAT2 = [
    "Version: 2.6.0",
    "File format: 2",
    "TRACE START [2026-12-12]",
    "1\t0\t0.000\t128\t{main}\t\tindex.php\t2\t",
    "2\t0\t0.010\t256\tmy_func\t\tlib.php\t10\t",
    "2\t1\t0.030\t256\tmy_func\t\tlib.php\t12\t",
    "1\t1\t0.050\t128\t{main}\t\tindex.php\t4\t",
    "TRACE END [2026-12-12] [128]",
  ].join("\n");

  it("pairs open/close rows into inclusive and self time (format 2)", () => {
    const profile = parseXdebugTrace(FORMAT2, { file: "trace.xt" });
    expect(profile.tool).toBe("xdebug-trace");
    const main = profile.functions.find((entry) => entry.function === "{main}");
    const fn = profile.functions.find((entry) => entry.function === "my_func");
    expect(main).toMatchObject({ inclusiveMs: 50, selfMs: 30, calls: 1 });
    expect(fn).toMatchObject({ inclusiveMs: 20, selfMs: 20, calls: 1 });
  });

  it("parses format 4 rows with an extra position column", () => {
    const format4 = [
      "Version: 3.1.0",
      "File format: 4",
      "TRACE START [2026-12-12]",
      "1\t0\t0\t0.000\t128\t{main}\tindex.php\t2",
      "2\t0\t1\t0.005\t256\tmy_func\tlib.php\t10",
      "2\t1\t1\t0.015\t256\tmy_func\tlib.php\t12",
      "1\t1\t0\t0.020\t128\t{main}\tindex.php\t4",
      "TRACE END [2026-12-12] [128]",
    ].join("\n");
    const profile = parseXdebugTrace(format4);
    const fn = profile.functions.find((entry) => entry.function === "my_func");
    expect(fn).toMatchObject({ inclusiveMs: 10, calls: 1 });
  });

  it("rejects empty input", () => {
    expect(() => parseXdebugTrace("", { file: "empty.xt" })).toThrow(/empty/);
  });

  it("rejects traces without rows", () => {
    expect(() => parseXdebugTrace("Version: 3.0.0\nFile format: 4")).toThrow(/No trace rows/);
  });

  it("rejects traces with only open rows", () => {
    const onlyOpen = ["TRACE START", "1\t0\t0.000\t128\t{main}\tindex.php\t2"].join("\n");
    expect(() => parseXdebugTrace(onlyOpen)).toThrow(/No function calls resolved/);
  });
});

describe("JMH parsers", () => {
  it("parses JMH JSON arrays through the shared benchmark parser", () => {
    const text = JSON.stringify([
      { benchmark: "com.app.MyBench.testFoo", mode: "avgt", primaryMetric: { score: 42.5, scoreUnit: "us/op" } },
    ]);
    const result = parseJmhJson(text);
    expect(result.tool).toBe("jmh");
    expect(result.runtime).toBe("jvm");
    expect(result.benchmarks[0]).toMatchObject({ name: "com.app.MyBench.testFoo" });
    expect(result.benchmarks[0]?.metrics[0]).toMatchObject({ name: "score", value: 42.5, unit: "us/op" });
  });

  it("parses JMH CSV exports", () => {
    const csv = [
      "Benchmark,Mode,Threads,Samples,Score,Score Error,Units",
      "com.app.MyBench.testFoo,thrpt,1,5,1234.5,12.3,ops/s",
    ].join("\n");
    const result = parseJmhCsv(csv);
    expect(result.tool).toBe("jmh");
    expect(result.benchmarks[0]?.name).toBe("com.app.MyBench.testFoo");
    expect(result.benchmarks[0]?.metrics[0]).toMatchObject({ name: "score", value: 1234.5, unit: "ops/s" });
    expect(result.benchmarks[0]?.metrics[1]).toMatchObject({ name: "scoreError", value: 12.3 });
    expect(result.benchmarks[0]?.iterations).toBe(5);
  });

  it("auto-detects JSON vs CSV input", () => {
    expect(parseJmhResult('[{"benchmark":"B","value":1}]').benchmarks).toHaveLength(1);
    const csv = "Benchmark,Score\nB,7";
    expect(parseJmhResult(csv).benchmarks[0]?.metrics[0]?.value).toBe(7);
  });

  it("rejects empty and malformed CSV documents", () => {
    expect(() => parseJmhCsv("")).toThrow(/no benchmark rows/);
    expect(() => parseJmhCsv("Benchmark\nB")).toThrow(/missing Benchmark or Score columns/);
    expect(() => parseJmhJson("{invalid")).toThrow(/Failed to parse/);
  });
});

describe("JFR events parser", () => {
  const EVENTS = JSON.stringify({
    recording: {
      startTime: "2026-12-12T00:00:00Z",
      stopTime: "2026-12-12T00:00:10Z",
      events: [
        {
          type: "jdk.ObjectAllocationInNewTLAB",
          startTime: "2026-12-12T00:00:01Z",
          objectClass: { name: "java.lang.String" },
          tlabSize: 1024,
        },
        {
          type: "jdk.ObjectAllocationSample",
          startTime: "2026-12-12T00:00:02Z",
          objectClass: { name: "byte[]" },
          weight: 4096,
        },
        {
          type: "jdk.SocketWrite",
          startTime: "2026-12-12T00:00:03Z",
          host: "10.0.0.5",
          bytesWritten: 256,
        },
        {
          type: "jdk.SocketRead",
          startTime: "2026-12-12T00:00:03Z",
          host: "10.0.0.5",
          bytesRead: 512,
        },
        {
          type: "jdk.JavaMonitorWait",
          startTime: "2026-12-12T00:00:04Z",
          monitorAddress: "0x7f00",
          duration: "PT0.25S",
        },
        {
          type: "jdk.ExceptionThrow",
          startTime: "2026-12-12T00:00:05Z",
          thrownClass: { name: "java.lang.IllegalStateException" },
        },
      ],
    },
  });

  it("aggregates allocation, socket, lock and exception events", () => {
    const result = parseJfrEvents(EVENTS, { file: "recording.jfr" });
    expect(result.file).toBe("recording.jfr");
    expect(result.durationMs).toBe(10000);
    expect(result.allocations.totalBytes).toBe(5120);
    expect(result.allocations.topSites[0]).toMatchObject({ objectClass: "byte[]", bytes: 4096 });
    expect(result.socketIo.readBytes).toBe(512);
    expect(result.socketIo.writeBytes).toBe(256);
    expect(result.socketIo.top[0]).toMatchObject({ host: "10.0.0.5", readBytes: 512, writeBytes: 256 });
    expect(result.locks.events).toBe(1);
    expect(result.locks.totalWaitMs).toBeCloseTo(250);
    expect(result.exceptions[0]).toMatchObject({ type: "java.lang.IllegalStateException", count: 1 });
  });

  it("rejects empty output", () => {
    expect(() => parseJfrEvents("", { file: "empty.jfr" })).toThrow(/empty/);
  });

  it("rejects documents without events", () => {
    expect(() => parseJfrEvents(JSON.stringify({ recording: {} }))).toThrow(/No events found/);
  });

  it("rejects recordings without relevant event types", () => {
    const unrelated = JSON.stringify({ events: [{ type: "jdk.CPULoad", startTime: "2026-12-12T00:00:00Z" }] });
    expect(() => parseJfrEvents(unrelated)).toThrow(/No allocation, socket, lock or exception events/);
  });
});
