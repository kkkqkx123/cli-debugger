/**
 * Tests for heap summary parsers
 */

import { describe, expect, it } from "vitest";
import {
  buildHeapSummary,
  parseHeapInfo,
  parseVmFlags,
  parseVmVersion,
} from "../jvm/jmap-heap.js";

const HEAP_INFO = `1234:
 garbage-first heap   total 118784K, used 2364K [0x000000008e800000, 0x0000000100000000)
  region size 1024K, 2 young (2048K), 0 survivors (0K)
 Metaspace       used 173K, committed 384K, reserved 1114112K
  class space    used 9K, committed 128K, reserved 1048576K
`;

const VM_FLAGS =
  "1234:\n-XX:InitialHeapSize=119537664 -XX:MaxHeapSize=1904214016 -XX:+UseG1GC -XX:ConcGCThreads=1 ";

const VM_VERSION =
  "1234:\nOpenJDK 64-Bit Server VM version 21.0.13.1+2\nJDK 21.0.13.1\n";

describe("heap parsers", () => {
  it("parses GC.heap_info sizes", () => {
    const info = parseHeapInfo(HEAP_INFO);
    expect(info.usedBytes).toBe(2364 * 1024);
    expect(info.committedBytes).toBe(118784 * 1024);
    expect(info.metaspaceUsedBytes).toBe(173 * 1024);
  });

  it("parses JDK 21+ heap info with reserved, committed and used", () => {
    const output = `1234:
 garbage-first heap   total reserved 1048576K, committed 67584K, used 5262K [0x00000000c0000000, 0x0000000100000000)
  region size 1024K, 1 young (1024K), 0 survivors (0K)
`;
    const info = parseHeapInfo(output);
    expect(info.committedBytes).toBe(67584 * 1024);
    expect(info.usedBytes).toBe(5262 * 1024);
  });

  it("parses VM flags for config and collector", () => {
    const flags = parseVmFlags(VM_FLAGS);
    expect(flags.initialBytes).toBe(119537664);
    expect(flags.maxBytes).toBe(1904214016);
    expect(flags.collector).toBe("G1");
    expect(flags.gcThreads).toBe(1);
  });

  it("parses VM version skipping the pid prefix", () => {
    expect(parseVmVersion(VM_VERSION)).toBe(
      "OpenJDK 64-Bit Server VM version 21.0.13.1+2",
    );
  });

  it("builds a complete heap summary", () => {
    const summary = buildHeapSummary({
      heapInfoOutput: HEAP_INFO,
      vmFlagsOutput: VM_FLAGS,
      vmVersionOutput: VM_VERSION,
      generations: [{ name: "Eden", used: 1024, capacity: 13312 * 1024 }],
    });
    expect(summary.vmVersion).toContain("OpenJDK");
    expect(summary.heapConfig.max).toBe(1904214016);
    expect(summary.heapUsage.used).toBe(2364 * 1024);
    expect(summary.gcConfig.collector).toBe("G1");
    expect(summary.generations).toHaveLength(1);
  });

  it("fails on invalid heap info", () => {
    expect(() => parseHeapInfo("no heap here")).toThrow();
  });
});
