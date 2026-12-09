/**
 * Unit tests for PHP/Ruby/Rust/.NET profilers (src/perf/profilers/)
 *
 * Focuses on target validation and pure parsing helpers; sampling paths
 * are covered by the runtime-profilers and e2e suites.
 */

import { describe, expect, it } from "vitest";
import { PerfError } from "../../errors.js";
import { PhpProfiler } from "../php.js";
import { RubyProfiler, parseMemoryProfilerReport } from "../ruby.js";
import { RustProfiler } from "../rust.js";
import { DotnetProfiler } from "../dotnet.js";
import type { PerfTarget } from "../../types/index.js";

const remoteNoPid: PerfTarget = { pid: 0, runtime: "jvm", source: "endpoint", remote: true };

describe("PhpProfiler target validation", () => {
  it("rejects remote targets without a pid", async () => {
    const profiler = new PhpProfiler();
    await expect(profiler.cpu(remoteNoPid)).rejects.toThrow(PerfError);
    await expect(profiler.cpu(remoteNoPid)).rejects.toThrow(/daemon or SSH/);
    await expect(profiler.dump(remoteNoPid)).rejects.toThrow(PerfError);
  });

  it("reports the tool detection surface without crashing", async () => {
    const profiler = new PhpProfiler();
    const detection = await profiler.detect();
    expect(typeof detection.phpspy).toBe("boolean");
    expect(typeof detection.xdebug).toBe("boolean");
    expect(typeof detection.spx).toBe("boolean");
  });
});

describe("RubyProfiler target validation", () => {
  it("rejects remote targets without a pid", async () => {
    const profiler = new RubyProfiler();
    await expect(profiler.cpu(remoteNoPid)).rejects.toThrow(PerfError);
    await expect(profiler.dump(remoteNoPid)).rejects.toThrow(PerfError);
  });

  it("detect() reports availability without a ruby toolchain", async () => {
    const profiler = new RubyProfiler();
    const detection = await profiler.detect();
    expect(typeof detection.available).toBe("boolean");
    expect(Array.isArray(detection.suggestions)).toBe(true);
  });
});

describe("RustProfiler target validation", () => {
  it("rejects remote targets without a pprof endpoint", async () => {
    const profiler = new RustProfiler();
    await expect(profiler.cpu(remoteNoPid)).rejects.toThrow(PerfError);
    await expect(profiler.cpu(remoteNoPid)).rejects.toThrow(/pprof HTTP endpoint/);
  });
});

describe("DotnetProfiler target validation", () => {
  it("rejects remote targets without a dotnet-monitor endpoint", async () => {
    const profiler = new DotnetProfiler();
    await expect(profiler.cpu(remoteNoPid)).rejects.toThrow(PerfError);
    await expect(profiler.cpu(remoteNoPid)).rejects.toThrow(/dotnet-monitor endpoint/);
  });
});

describe("parseMemoryProfilerReport", () => {
  it("parses allocated-by-location sections into top allocations", () => {
    const report = `
Allocated memory report
=======================

 Total allocated: 15,000 bytes

 allocated memory by location
 ----------------------------
   10,000  /app/worker.rb:42
    5,000  /app/main.rb:10
`;
    const profile = parseMemoryProfilerReport(report);
    expect(profile.tool).toBe("ruby-memory-profiler");
    expect(profile.peakBytes).toBe(15000);
    expect(profile.topAllocs[0]).toEqual({
      location: "/app/worker.rb:42",
      sizeBytes: 10000,
      count: 0,
    });
    expect(profile.topAllocs[1]?.sizeBytes).toBe(5000);
    expect(profile.timeline).toEqual([]);
  });

  it("throws a parse error when no memory section exists", () => {
    expect(() => parseMemoryProfilerReport("no relevant section here")).toThrow(PerfError);
    expect(() => parseMemoryProfilerReport("no relevant section here")).toThrow(
      /Failed to parse memory_profiler report/,
    );
  });

  it("tolerates comma-formatted numbers", () => {
    const profile = parseMemoryProfilerReport(
      "allocated memory by location\n  1,234,567  a.rb:1\n",
    );
    expect(profile.topAllocs[0]?.sizeBytes).toBe(1234567);
  });

  it("uses the header total instead of summing duplicated sections", () => {
    const report = `
Total allocated: 1080 bytes (23 objects)
Total retained:  320 bytes (8 objects)

allocated memory by gem
-----------------------------------
      1080  other

allocated memory by file
-----------------------------------
      1080  /app/work.rb

allocated memory by location
-----------------------------------
      1080  /app/work.rb:0

allocated memory by class
-----------------------------------
      1000  String
        80  Array

allocated objects by gem
-----------------------------------
        23  other
`;
    const profile = parseMemoryProfilerReport(report);
    expect(profile.peakBytes).toBe(1080);
    expect(profile.topAllocs).toHaveLength(1);
    expect(profile.topAllocs[0]).toEqual({
      location: "/app/work.rb:0",
      sizeBytes: 1080,
      count: 0,
    });
  });
});
