/**
 * Native perf parser tests
 *
 * Covers `perf annotate --stdio`, `perf script` (folded and raw) and
 * `perf trace` text parsing, plus the rejection paths for empty input.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parsePerfAnnotate } from "../native/perf-annotate.js";
import { parsePerfScript } from "../native/perf-script.js";
import { parsePerfTrace } from "../native/perf-trace.js";
import { PerfError } from "../../errors.js";

/** Real captures checked in under ./fixtures/perf (see its README). */
const FIXTURE_DIR = new URL("./fixtures/perf/", import.meta.url);

function readFixture(name: string): string {
  return readFileSync(new URL(name, FIXTURE_DIR), "utf8");
}

const ANNOTATE_TEXT = [
  " Percent |\tSource code & Disassembly of busy for cycles:Pu (4 samples, percent: local period)",
  "--------------------------------------------------------------------------------------------------",
  "         :",
  "         :",
  "         :",
  "         : 3      Disassembly of section .text:",
  "         :",
  "         : 5      0000000000400744 <main>:",
  "         : 6      main():",
  "         : 7      #include <string.h>",
  "         :",
  "         : 12     int main(void) {",
  "    0.00 :   400744: stp     x29, x30, [sp, #-160]!",
  "    0.00 :   400748: mov     x29, sp",
  "         : 10     for (long i = 0; i < 50000000L; i++) {",
  "    0.00 :   40074c: str     xzr, [sp, #152]",
  "   25.05 :   400754: add     x4, sp, #0x10 // busy_program.c:10",
  "    0.00 :   400758: ldr     x3, [sp, #152]",
  "   49.93 busy_program.c:9",
].join("\n");

const SCRIPT_TEXT = [
  "busy     477  6832.660184:          1 cycles:Pu: ",
  "	    ff022b053908 [unknown] (/usr/lib64/libc.so.6)",
  "	    ff022b050d54 __snprintf+0x84 (/usr/lib64/libc.so.6)",
  "	          400770 main+0x2c (/tmp/busy)",
  "",
  "busy     477  6832.660229:          1 cycles:Pu: ",
  "	    ff022b053908 [unknown] (/usr/lib64/libc.so.6)",
  "	          400770 main+0x2c (/tmp/busy)",
  "",
].join("\n");

const TRACE_TEXT = [
  "     0.123 ( 0.005 ms):   busy/477 openat(dfd: CWD, filename: 0x400) = 3",
  "     0.456 ( 0.001 ms):   busy/477 read(fd: 3, buf: 0x7ff, count: 4096) = -1",
].join("\n");

describe("perf annotate parser", () => {
  it("keeps the function, source lines and instruction hotspots", () => {
    const result = parsePerfAnnotate(ANNOTATE_TEXT);
    expect(result.dso).toBe("busy");
    expect(result.event).toBe("cycles:Pu");
    expect(result.function).toBe("main");
    expect(result.sampleCount).toBe(4);
    expect(result.lines.some((line) => line.sourceLine === 12)).toBe(true);
    const hottest = result.hotSpots[0];
    expect(hottest?.percentage).toBe(25.05);
    expect(hottest?.instruction).toContain("add");
    expect(hottest?.sourceLine).toBe(10);
    expect(result.sourceSummary[0]).toMatchObject({
      file: "busy_program.c",
      line: 9,
      percentage: 49.93,
    });
  });

  it("rejects output without annotated rows", () => {
    expect(() => parsePerfAnnotate("no rows here")).toThrow(PerfError);
  });
});

describe("perf script parser", () => {
  it("folds stacks root-first and merges duplicates", () => {
    const result = parsePerfScript(SCRIPT_TEXT);
    expect(result.mode).toBe("folded");
    expect(result.eventCount).toBe(2);
    expect(result.sampleCount).toBe(2);
    expect(result.foldedStacks).toHaveLength(2);
    expect(result.foldedStacks[0]).toContain("main+0x2c");
    expect(result.foldedStacks[0]).toMatch(/ \d+$/);
    expect(result.events).toBeUndefined();
  });

  it("keeps raw events leaf-first when requested", () => {
    const result = parsePerfScript(SCRIPT_TEXT, { mode: "raw" });
    expect(result.mode).toBe("raw");
    expect(result.events).toHaveLength(2);
    expect(result.events?.[0]).toMatchObject({
      comm: "busy",
      pid: 477,
      event: "cycles:Pu",
    });
    expect(result.events?.[0]?.stack[0]).toBe("[unknown]");
  });

  it("rejects output without samples", () => {
    expect(() => parsePerfScript("")).toThrow(PerfError);
  });
});

describe("perf trace parser", () => {
  it("builds a syscall timeline with aggregates", () => {
    const result = parsePerfTrace(TRACE_TEXT);
    expect(result.totalCalls).toBe(2);
    expect(result.syscalls[0]).toMatchObject({ syscall: "openat", count: 1 });
    expect(result.syscalls[1]).toMatchObject({
      syscall: "read",
      errors: 1,
      count: 1,
    });
    expect(result.events[1]).toMatchObject({
      comm: "busy",
      pid: 477,
      syscall: "read",
      durationMs: 0.001,
      result: "-1",
    });
  });

  it("rejects output without syscall events", () => {
    expect(() => parsePerfTrace("nothing")).toThrow(PerfError);
  });
});

describe("real perf captures", () => {
  it("annotates the checked-in perf annotate capture", () => {
    const result = parsePerfAnnotate(readFixture("annotate-main.txt"));
    expect(result.dso).toBe("hot_loop");
    expect(result.function).toBe("main");
    expect(result.sampleCount).toBeGreaterThan(0);
    expect(result.lines.some((line) => line.instruction !== undefined)).toBe(
      true,
    );
    expect(result.hotSpots.length).toBeGreaterThan(0);
    expect(result.sourceSummary[0]?.file).toBe("hot_loop.c");
  });

  it("folds the checked-in perf script capture", () => {
    const result = parsePerfScript(readFixture("script-raw.txt"));
    expect(result.eventCount).toBeGreaterThan(0);
    expect(result.sampleCount).toBe(result.eventCount);
    expect(result.foldedStacks.length).toBeGreaterThan(0);
    expect(result.foldedStacks.join("\n")).toContain("main+0x30");
    const raw = parsePerfScript(readFixture("script-raw.txt"), {
      mode: "raw",
    });
    expect(raw.events?.length).toBeGreaterThan(0);
    expect(raw.events?.[0]?.stack.length).toBeGreaterThan(0);
  });

  it("parses the checked-in syscall capture", () => {
    const result = parsePerfTrace(readFixture("trace-sample.txt"));
    expect(result.totalCalls).toBe(8);
    expect(result.syscalls.map((entry) => entry.syscall)).toEqual(
      expect.arrayContaining(["openat", "read", "mmap", "close"]),
    );
    expect(result.events[0]?.comm).toBe("true");
  });
});