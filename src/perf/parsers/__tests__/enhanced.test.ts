/**
 * Unit tests for Phase 2.5 / 3 parsers (enhanced toolchains)
 *
 * All parsers are pure text transforms; fixtures are minimal but
 * representative samples of real tool output.
 */

import { describe, expect, it } from "vitest";
import { parseCachegrind } from "../native/cachegrind.js";
import { parseCallgrind } from "../native/callgrind.js";
import { parseGoTrace } from "../go/go-trace.js";
import { parseHelgrind } from "../native/helgrind.js";
import { parseHeaptrack } from "../native/heaptrack.js";
import { parseJfrJson } from "../jvm/jfr.js";
import { parseNodeReport, parseTraceEvents } from "../node/node-report.js";
import { parsePerfOffCpu, parsePerfLock } from "../native/perf-offcpu.js";
import { parsePerfReport, parseFoldedStacks } from "../native/perf-report.js";
import { parsePerfStat } from "../native/perf-stat.js";
import { parseMassif } from "../native/massif.js";
import {
  parseMemInfo,
  parsePidstat,
  parseProcIo,
  parseSmapsRollup,
} from "../system/system.js";
import { parseStraceSummary } from "../native/strace-summary.js";

const PERF_STAT = `Performance counter stats for 'process':

      1,234,567      cycles                    #    0.123 GHz
         12.34 msec task-clock                #    0.012 CPUs utilized
             100      context-switches
               5      cpu-migrations
              10      page-faults
`;

const PERF_REPORT = `  50.00%    50.00%  app  app  [.] main.busy
  30.00%    30.00%  app  app  [k] schedule
`;

const FOLDED = `main;foo;bar 100
main;foo;baz 50
other 10
`;

const CACHEGRIND_NEW = `--------------------------------------------------------------------------------
-- Summary
--------------------------------------------------------------------------------
Ir_________________

21,133,449 (100.0%)  PROGRAM TOTALS

--------------------------------------------------------------------------------
-- File:function summary
--------------------------------------------------------------------------------
  Ir_________________  file:function

< 21,000,067 (99.4%,  99.4%)  /tmp/native-e2e/app.c:
  21,000,030 (99.4%)            helper

<    129,009  (0.6%, 100.0%)  ???:
     128,152  (0.6%)            ???

--------------------------------------------------------------------------------
-- Function:file summary
--------------------------------------------------------------------------------
  Ir_________________  function:file

> 21,000,030 (99.4%,  99.4%)  helper:/tmp/native-e2e/app.c

>    128,152  (0.6%, 100.0%)  ???:???
`;

const CALLGRIND = `--------------------------------------------------------------------------------
Ir                     Dr                     Dw  I1mr   D1mr   D1mw  File:Function
--------------------------------------------------------------------------------
  1,000 (100.0%)       100  50  10  5  2  1 1  /tmp/x.go:main.busy
    500 (50.0%)         50  25   5  2  1  0 1  /tmp/x.go:main.helper
`;

const CACHEGRIND = `I   refs:      1,000
I1  misses:        100
D   refs:      2,000
D1  misses:        200
LL misses:         50
  1,000  500  100  50  10  5  2  1  /tmp/x.c:main
`;

const HELGRIND_RACE = `==123== Possible data race during write of size 4 at 0xABC by thread #2
==123==    at 0x401234: main (race.c:10)
==123==  This could be a data race because there is no happens-before edge
==123== ERROR SUMMARY: 1 errors from 1 contexts
`;

const HELGRIND_CLEAN = `==123== ERROR SUMMARY: 0 errors from 0 contexts (suppressed: 0 from 0)
`;

const MASSIF = `#-----------
snapshot=0
#-----------
time=0
mem_heap_B=1000
mem_heap_extra_B=100
heap_tree=empty
#-----------
snapshot=1
#-----------
time=1000000
mem_heap_B=5000
mem_heap_extra_B=200
heap_tree=main
`;

const HEAPTRACK = `peak heap memory consumption: 12.34M
12.00M in 100 allocations at 0x1 (/tmp/app)
 1.00M in 10 allocations at 0x2 (/tmp/lib)
`;

const OFFCPU = `main;entry;sys_read 200
main;entry;do_futex 100
`;

const PERF_LOCK = `  contented lock  10  12.500 ms
  other lock  2  1.000 ms
`;

const STRACE = `  % time     seconds  usecs/call     calls    errors syscall
------ ----------- ----------- --------- --------- ----------------
  50.00    0.000100           2       100         0 read
  50.00    0.000100           5        20         1 write
------ ----------- ----------- --------- --------- ----------------
 100.00    0.000200                   120         1 total
`;

const JFR_JSON = JSON.stringify({
  recording: {
    startTime: "2026-01-01T00:00:00Z",
    stopTime: "2026-01-01T00:00:10Z",
    events: [
      { type: "jdk.GarbageCollection", duration: "PT0.5S" },
      { type: "jdk.Compilation", duration: "PT1S", method: "com.App.hot" },
      { type: "jdk.ThreadPark", duration: "PT0.1S" },
      { type: "jdk.JavaExceptionThrow", exceptionClass: "java.lang.OOM" },
      {
        type: "jdk.GarbageCollection",
        values: { startTime: "2026-01-01T00:00:01Z", duration: "PT0.25S" },
      },
    ],
  },
});

const GO_TRACE = `goroutines max: 42
goroutines created: 100
runnable avg: 1.5
p99 latency: 12.5 ms
gc count: 3
gc pause: 25.0 ms
blocked net: 100.0 ms
`;

const NODE_REPORT = JSON.stringify({
  header: { event: "signal", trigger: "SIGUSR2", nodeVersion: "v26.0.0" },
  javascriptHeap: { usedMemory: 1024, totalMemory: 4096 },
});

const TRACE_EVENTS = JSON.stringify({
  traceEvents: [{ name: "a" }, { name: "a" }, { name: "b" }],
});

describe("enhanced parsers", () => {
  it("parses perf stat counters", () => {
    const stat = parsePerfStat(PERF_STAT, { durationMs: 5000 });
    expect(stat.durationMs).toBe(5000);
    expect(stat.taskClockMs).toBeCloseTo(12.34);
    expect(stat.contextSwitches).toBe(100);
    expect(stat.events.length).toBeGreaterThan(0);
  });

  it("parses perf report and folded stacks", () => {
    const profile = parsePerfReport(PERF_REPORT, { durationMs: 1000 });
    expect(profile.tool).toBe("perf");
    expect(profile.hotSpots[0]?.symbol).toContain("main.busy");
    const folded = parseFoldedStacks(FOLDED, { durationMs: 1000 });
    expect(folded.sampleCount).toBe(160);
    expect(folded.hotSpots[0]?.symbol).toBe("bar");
    expect(folded.foldedStacks).toHaveLength(3);
  });

  it("parses callgrind and cachegrind", () => {
    const call = parseCallgrind(CALLGRIND);
    expect(call.functions.length).toBeGreaterThan(0);
    expect(call.functions[0]?.function).toContain("main.busy");
    const cache = parseCachegrind(CACHEGRIND);
    expect(cache.cacheMissRate).toBeGreaterThan(0);
    expect(cache.functions.length).toBeGreaterThan(0);
  });

  it("parses newer cg_annotate section output without double counting", () => {
    const cache = parseCachegrind(CACHEGRIND_NEW);
    const names = cache.functions.map((entry) => entry.function);
    expect(names).toContain("helper");
    // The File:function and Function:file views list the same costs;
    // only the first section is parsed.
    expect(names.filter((name) => name.startsWith("helper"))).toHaveLength(1);
    expect(names.some((name) => name.startsWith("<") || name.startsWith(">"))).toBe(false);
    expect(cache.functions[0]?.selfMs).toBe(21000030);
  });

  it("parses helgrind races and clean runs", () => {
    const raced = parseHelgrind(HELGRIND_RACE);
    expect(raced.races).toHaveLength(1);
    const clean = parseHelgrind(HELGRIND_CLEAN);
    expect(clean.races).toHaveLength(0);
  });

  it("parses massif snapshots", () => {
    const memory = parseMassif(MASSIF);
    expect(memory.tool).toBe("massif");
    expect(memory.peakBytes).toBe(5000);
    expect(memory.timeline).toHaveLength(2);
  });

  it("parses heaptrack summaries", () => {
    const memory = parseHeaptrack(HEAPTRACK);
    expect(memory.peakBytes).toBeGreaterThan(0);
    expect(memory.topAllocs.length).toBeGreaterThan(0);
  });

  it("parses off-cpu and lock reports", () => {
    const offCpu = parsePerfOffCpu(OFFCPU, { durationMs: 1000 });
    expect(offCpu.totalOffCpuMs).toBe(300);
    expect(offCpu.hotSpots[0]?.symbol).toContain("sys_read");
    const lock = parsePerfLock(PERF_LOCK, { durationMs: 1000 });
    expect(lock.contentions).toHaveLength(2);
    expect(lock.contentions[0]?.lock).toContain("contented");
  });

  it("parses strace summaries", () => {
    const summary = parseStraceSummary(STRACE, { durationMs: 1000 });
    expect(summary.totalCalls).toBe(120);
    expect(summary.calls[0]?.syscall).toBe("read");
  });

  it("parses JFR json events", () => {
    const summary = parseJfrJson(JFR_JSON, { file: "rec.jfr" });
    expect(summary.gc.count).toBe(2);
    expect(summary.gc.totalPauseMs).toBeCloseTo(750);
    expect(summary.compilation.totalMs).toBeCloseTo(1000);
    expect(summary.exceptions[0]?.type).toBe("java.lang.OOM");
    expect(summary.durationMs).toBe(10000);
  });

  it("parses go trace summaries", () => {
    const trace = parseGoTrace(GO_TRACE, { file: "trace.out" });
    expect(trace.goroutines.max).toBe(42);
    expect(trace.gc.count).toBe(3);
    expect(trace.blocking.length).toBeGreaterThan(0);
  });

  it("parses node reports and trace events", () => {
    const report = parseNodeReport(NODE_REPORT, { file: "report.json" });
    expect(report.heapUsedBytes).toBe(1024);
    expect(report.trigger).toBe("signal");
    const events = parseTraceEvents(TRACE_EVENTS);
    expect(events.events).toBe(3);
    expect(events.top[0]).toEqual({ name: "a", count: 2 });
  });

  it("parses system outputs", () => {
    const io = parseProcIo("rchar: 1\nwchar: 2\nread_bytes: 100\nwrite_bytes: 50\n");
    expect(io.readBytes).toBe(100);
    expect(io.writeBytes).toBe(50);
    const smaps = parseSmapsRollup("Pss:  100 kB\nRss:  200 kB\nSwap:  0 kB\n");
    expect(smaps.pssBytes).toBe(100 * 1024);
    const meminfo = parseMemInfo("MemTotal: 1000 kB\nMemAvailable: 400 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n");
    expect(meminfo.totalBytes).toBe(1000 * 1024);
    const pidstat = parsePidstat(
      "Linux 6.18 (host)  01/01/26  x86_64  (8 CPU)\n\n12:00:01  UID  PID  %usr %system %guest %wait %CPU CPU Command\n12:00:01 1000  123  1.00 2.00 0.00 0.10 3.00 0 cmd",
    );
    expect(pidstat[0]?.cpuPercent).toBeCloseTo(3);
  });
});
