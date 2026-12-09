/**
 * Unit tests for language parsers (Rust / .NET / Ruby / PHP and shared speedscope)
 */

import { describe, expect, it } from "vitest";
import { PerfError } from "../../errors.js";
import { parseCachegrindFile } from "../native/cachegrind.js";
import {
  parseCriterionBenchmarks,
  parseCriterionEstimate,
} from "../common/criterion.js";
import { parseDhat } from "../native/dhat.js";
import {
  dotnetCountersToGc,
  parseDotnetCounters,
} from "../dotnet/dotnet-counters.js";
import { parseDotnetMonitorMetrics } from "../dotnet/dotnet-monitor-metrics.js";
import { parsePhpSpyFolded } from "../php/phpspy.js";
import { parseRbSpyDump } from "../ruby/rbspy.js";
import { parseSosHistogram } from "../dotnet/sos-histo.js";
import { parseSosThreads } from "../dotnet/sos-threads.js";
import { parseSpeedscope } from "../common/speedscope.js";
import { parseSpx } from "../php/spx.js";
import { parseStackprof } from "../ruby/stackprof.js";
import { parseXhprof } from "../php/xhprof.js";

describe("language parsers", () => {
  it("converts speedscope samples into folded stacks and hotspots", () => {
    const parsed = parseSpeedscope({
      shared: { frames: [{ name: "main" }, { name: "work" }] },
      profiles: [
        {
          type: "sampled",
          samples: [[0, 1], [1]],
          weights: [10, 30],
        },
      ],
    });
    expect(parsed.sampleCount).toBe(2);
    expect(parsed.foldedStacks).toContain("main;work 10");
    expect(parsed.hotSpots[0]?.symbol).toBe("work");
    expect(parsed.hotSpots[0]?.percentage).toBe(100);
  });

  it("rejects speedscope documents without samples", () => {
    expect(() => parseSpeedscope({ profiles: [{ samples: [] }] })).toThrow(
      PerfError,
    );
  });

  it("parses criterion estimates in milliseconds", () => {
    const benchmark = parseCriterionEstimate(
      {
        mean: { point_estimate: 2_000_000 },
        median: { point_estimate: 1_000_000 },
      },
      "bench/add",
    );
    expect(benchmark.meanNs).toBe(2_000_000);
    const profile = parseCriterionBenchmarks([
      {
        name: "bench/add",
        input: JSON.stringify({ mean: { point_estimate: 2_000_000 } }),
      },
    ]);
    expect(profile.tool).toBe("criterion");
    expect(profile.functions[0]?.inclusiveMs).toBe(2);
  });

  it("parses DHAT program points", () => {
    const profile = parseDhat({
      pps: [
        { tb: 1000, tl: 2, fs: [{ fn: "alloc", file: "a.rs", line: 3 }] },
        { tb: 500, tl: 1, fs: [{ fn: "other" }] },
      ],
    });
    expect(profile.tool).toBe("dhat");
    expect(profile.peakBytes).toBe(1500);
    expect(profile.topAllocs[0]?.location).toContain("alloc");
  });

  it("parses dotnet-counters JSON lines and derives GC stats", () => {
    const text = [
      JSON.stringify({
        provider: "System.Runtime",
        name: "gen-0-gc-count",
        value: 1,
      }),
      JSON.stringify({
        provider: "System.Runtime",
        name: "gen-0-gc-count",
        value: 2,
      }),
      JSON.stringify({
        ProviderName: "System.Runtime",
        Name: "gen-2-gc-count",
        Value: 1,
      }),
      JSON.stringify({
        provider: "System.Runtime",
        name: "time-in-gc",
        value: 15,
      }),
    ].join("\n");
    const summary = parseDotnetCounters(text, 10_000);
    expect(summary.totalGcCount).toBe(3);
    expect(summary.pausePercent).toBe(15);
    const gc = dotnetCountersToGc(summary);
    expect(gc.runtime).toBe("dotnet");
    expect(gc.findings.some((finding) => finding.code === "GC_FREQUENT")).toBe(
      true,
    );
  });

  it("parses dotnet-counters JSON documents with display names", () => {
    const text = JSON.stringify({
      TargetProcess: "dotnet",
      Events: [
        { name: "Gen 0 GC Count (Count / 1 sec)", value: 4 },
        { name: "Gen 2 GC Count (Count / 1 sec)", value: 1 },
        { name: "% Time in GC since last GC (%)", value: 12.5 },
        { name: "Time paused by GC (ms / 1 sec)", value: 8 },
      ],
    });
    const summary = parseDotnetCounters(text, 4000);
    expect(summary.totalGcCount).toBe(5);
    expect(summary.pausePercent).toBe(12.5);
    expect(summary.totalPauseMs).toBe(8);
  });

  it("parses real dotnet-counters CSV output", () => {
    const text = [
      "Timestamp,Provider,Counter Name,Counter Type,Mean/Increment",
      "12/08/2026 21:53:32,System.Runtime,Gen 0 GC Count (Count / 1 sec),Rate,3",
      "12/08/2026 21:53:32,System.Runtime,Gen 2 GC Count (Count / 1 sec),Rate,1",
      "12/08/2026 21:53:32,System.Runtime,% Time in GC since last GC (%),Metric,8.5",
      "12/08/2026 21:53:32,System.Runtime,Time paused by GC (ms / 1 sec),Rate,12",
    ].join("\n");
    const summary = parseDotnetCounters(text, 3000);
    expect(summary.totalGcCount).toBe(4);
    expect(summary.pausePercent).toBe(8.5);
    expect(summary.totalPauseMs).toBe(12);
  });

  it("parses dotnet-monitor Prometheus GC metrics", () => {
    const text = [
      "# HELP dotnet_gc_collections_total Number of GCs",
      'dotnet_gc_collections_total{generation="0"} 5',
      'dotnet_gc_collections_total{generation="2"} 1',
      "dotnet_gc_time_in_gc_percentage 12.5",
      "dotnet_gc_pause_time_seconds_total 0.25",
    ].join("\n");
    const summary = parseDotnetMonitorMetrics(text, 10_000);
    expect(summary.totalGcCount).toBe(6);
    expect(summary.pausePercent).toBe(12.5);
    expect(summary.totalPauseMs).toBe(250);
  });

  it("rejects non-Prometheus dotnet-monitor output", () => {
    expect(() => parseDotnetMonitorMetrics("not metrics", 1000)).toThrow(
      PerfError,
    );
  });

  it("parses SOS dumpheap -stat output", () => {
    const histogram = parseSosHistogram(
      [
        "              MT    Count    TotalSize Class Name",
        "00007f0000000001      10         1024 System.String",
        "00007f0000000002       2         2048 MyApp.Order",
        "Total 12 objects",
      ].join("\n"),
    );
    expect(histogram.rows[0]?.className).toBe("MyApp.Order");
    expect(histogram.totalBytes).toBe(3072);
    expect(histogram.totalInstances).toBe(12);
  });

  it("parses SOS dumpheap output with thousands separators", () => {
    const histogram = parseSosHistogram(
      [
        "          MT    Count    TotalSize Class Name",
        "00007f0000000001   1,002    4,099,318 System.Byte[]",
        "00007f0000000002       2        2,048 MyApp.Order",
        "00007f0000000003     507      169,664 Free",
        "Total 1,511 objects, 4,271,030 bytes",
      ].join("\n"),
    );
    expect(histogram.rows[0]?.className).toBe("System.Byte[]");
    expect(histogram.rows[0]?.instances).toBe(1002);
    expect(histogram.totalBytes).toBe(4_101_366);
    expect(histogram.totalInstances).toBe(1004);
  });

  it("parses SOS thread dumps", () => {
    const dump = parseSosThreads(
      ["Thread 1", "  System.Threading.ThreadPoolWorkQueue", "  Main()"].join(
        "\n",
      ),
    );
    expect(dump.threads).toHaveLength(1);
    expect(dump.threads[0]?.frames).toHaveLength(2);
  });

  it("parses real SOS clrthreads and clrstack output", () => {
    const dump = parseSosThreads(
      [
        "ThreadCount:      5",
        " DBG   ID     OSID ThreadOBJ           State GC Mode     GC Alloc Context                  Domain           Count Apt Exception",
        "   0    1      32a 0000AAC58D9D0D70  2020020 Preemptive  0000FF486B01E3F0:0000FF486B01F0B0 0000AAC58D9B7EB0 -00001 Ukn ",
        "   5    2      330 0000AAC58D9D7E10    21220 Preemptive  0000FF486B0002C8:0000FF486B000FD0 0000AAC58D9B7EB0 -00001 Ukn (Finalizer) ",
        "OS Thread Id: 0x32a",
        "        Child SP               IP Call Site",
        "0000FFFFC26C1BE0 0000ff888427d1b4 [HelperMethodFrame: 0000ffffc26c1be0] System.Threading.Thread.SleepInternal(Int32)",
        "0000FFFFC26C1D50 0000FF887CA127B4 System.Threading.Thread.Sleep(Int32) [/_/src/libraries/System.Private.CoreLib/src/System/Threading/Thread.cs @ 367]",
        "OS Thread Id: 0x330",
        "        Child SP               IP Call Site",
        "0000FF88798FF700 0000ff888427d1b4 [DebuggerU2MCatchHandlerFrame: 0000ff88798ff700] ",
      ].join("\n"),
    );
    expect(dump.threads).toHaveLength(2);
    const worker = dump.threads.find((thread) => thread.name !== "Finalizer");
    expect(worker?.id).toBe("1");
    expect(worker?.frames).toHaveLength(2);
    expect(dump.threads.some((thread) => thread.name === "Finalizer")).toBe(
      true,
    );
  });

  it("parses rbspy dumps", () => {
    const dump = parseRbSpyDump(
      ["Thread 0 (id: 123) (state: Running)", "    main.rb:10"].join("\n"),
    );
    expect(dump.threads[0]?.id).toBe("123");
    expect(dump.threads[0]?.frames[0]?.line).toBe("main.rb:10");
  });

  it("parses stackprof JSON profiles", () => {
    const profile = parseStackprof(
      JSON.stringify({
        mode: "cpu",
        samples: 100,
        frames: [{ name: "work", self: 30 }],
      }),
    );
    expect(profile.tool).toBe("stackprof");
    expect(profile.hotSpots[0]?.percentage).toBe(30);
  });

  it("parses phpspy folded stacks", () => {
    const profile = parsePhpSpyFolded(
      ["main;foo;bar 5", "main;foo 3"].join("\n"),
    );
    expect(profile.tool).toBe("phpspy");
    expect(profile.sampleCount).toBe(8);
    expect(profile.hotSpots[0]?.symbol).toBe("bar");
  });

  it("parses php-spx JSON reports", () => {
    const result = parseSpx({
      functions: [
        { name: "foo", wall_time: 100, memory: 2048, calls: 2 },
        { name: "bar", wall_time: 300, memory: 1024, calls: 1 },
      ],
    });
    expect(result.cpu.tool).toBe("php-spx");
    expect(result.cpu.hotSpots[0]?.symbol).toBe("bar");
    expect(result.memory.peakBytes).toBe(3072);
  });

  it("parses XHProf call edges", () => {
    const profile = parseXhprof({
      profile: {
        "main()": { ct: 1, wt: 1000 },
        "main()==>foo": { ct: 2, wt: 500 },
      },
    });
    expect(profile.tool).toBe("xhprof");
    const foo = profile.functions.find((entry) => entry.function === "foo");
    expect(foo?.inclusiveMs).toBe(0.5);
  });

  it("parses raw cachegrind files such as Xdebug output", () => {
    const content = [
      "events: Time Memory",
      "fl=(1) php:internal",
      "fn=(1) php::foo",
      "1 1000 512",
      "2 500 256",
      "fn=(2) php::bar",
      "1 200 128",
    ].join("\n");
    const profile = parseCachegrindFile(content);
    expect(profile.functions[0]?.function).toContain("php::foo");
    expect(profile.functions[0]?.selfMs).toBe(1.5);
  });

  it("converts Xdebug 10ns cachegrind ticks to milliseconds", () => {
    const content = [
      "events: Time_(10ns) Memory_(bytes)",
      "fl=(1) Command line code",
      "fn=(1) {main}",
      "1 157797 32",
    ].join("\n");
    const profile = parseCachegrindFile(content);
    // 157797 ticks * 10ns = 1.57797ms
    expect(profile.functions[0]?.selfMs).toBeCloseTo(1.57797, 5);
  });

  it("converts ruby-prof wall_time (microseconds) to milliseconds", () => {
    const content = ["events: wall_time", "fl=", "fn=Integer::times", "0 92055"].join(
      "\n",
    );
    const profile = parseCachegrindFile(content);
    // 92055us = 92.055ms
    expect(profile.functions[0]?.selfMs).toBeCloseTo(92.055, 3);
  });
});
