import { describe, it, expect } from "vitest";
import { parseGoBench } from "../go/bench.js";
import { parseNodeProfProcess } from "../node/node-prof.js";
import { parseCpuProfileInput } from "../common/profile-input.js";
import { PerfError, PerfErrorCode } from "../../errors.js";

const GO_BENCH = `
goos: linux
goarch: amd64
pkg: example.com/bench
BenchmarkFoo-8         1000000    1234 ns/op    512 B/op    5 allocs/op
BenchmarkFoo-8         1000000    1200 ns/op    512 B/op    5 allocs/op
BenchmarkBar/parallel-8  500000  2000 ns/op
PASS
ok  	example.com/bench	3.0s
`;

const NODE_PROF = `
 [Summary]:
   ticks  total  nonlib   name
      3    5.9%    6.1%  JavaScript
      1    2.0%    2.1%  C++

 [JavaScript]:
   ticks  total  nonlib   name
      2    3.9%    4.1%  LazyCompile: *foo /app/index.js:1:1
      1    2.0%    2.1%  LazyCompile: ~bar /app/index.js:5:1

 [C++]:
   ticks  total  nonlib   name
      1    2.0%    2.1%  v8::internal::Runtime_Compile
`;

describe("go bench parser", () => {
  it("aggregates repeated rows with the median sample", () => {
    const result = parseGoBench(GO_BENCH);
    expect(result.tool).toBe("go-bench");
    expect(result.runtime).toBe("go");
    const foo = result.benchmarks.find((entry) => entry.name === "BenchmarkFoo");
    expect(foo?.metrics).toEqual([
      { name: "ns/op", value: 1217, unit: "ns/op" },
      { name: "B/op", value: 512, unit: "B/op" },
      { name: "allocs/op", value: 5, unit: "allocs/op" },
    ]);
    expect(foo?.samples).toEqual([1234, 1200]);
    expect(result.benchmarks.some((entry) => entry.name === "BenchmarkBar/parallel")).toBe(true);
  });

  it("returns an empty-samples entry when no rows match", () => {
    expect(() => parseGoBench("goos: linux\nPASS\n")).toThrow(PerfError);
    try {
      parseGoBench("goos: linux\nPASS\n");
    } catch (error) {
      expect((error as PerfError).code).toBe(PerfErrorCode.OutputParseError);
    }
  });
});

describe("node prof-process parser", () => {
  it("reads JavaScript and C++ tick rows", () => {
    const profile = parseNodeProfProcess(NODE_PROF);
    expect(profile.tool).toBe("node-cpuprof");
    expect(profile.sampleCount).toBe(4);
    expect(profile.hotSpots[0]).toMatchObject({ symbol: "LazyCompile: *foo /app/index.js:1:1", percentage: 50 });
    expect(profile.foldedStacks).toContain(
      "v8::internal::Runtime_Compile 1",
    );
  });

  it("rejects output without tick rows", () => {
    expect(() => parseNodeProfProcess("[Summary]:\n  no rows\n")).toThrow(PerfError);
  });
});

describe("CPU profile input parser", () => {
  it("parses a CpuProfile JSON document", () => {
    const profile = parseCpuProfileInput(
      JSON.stringify({
        tool: "perf",
        durationMs: 1000,
        sampleCount: 10,
        foldedStacks: ["main;foo 6", "main;bar 4"],
        hotSpots: [{ symbol: "foo", percentage: 60 }],
      }),
    );
    expect(profile.hotSpots[0]).toEqual({ symbol: "foo", percentage: 60 });
  });

  it("derives hot spots from folded stacks", () => {
    const profile = parseCpuProfileInput("main;foo;bar 30\nmain;foo 10\nmain;baz 60");
    expect(profile.sampleCount).toBe(100);
    expect(profile.hotSpots[0]).toMatchObject({ symbol: "baz", percentage: 60 });
    expect(profile.foldedStacks).toEqual(["main;foo;bar 30", "main;foo 10", "main;baz 60"]);
  });

  it("accepts a JSON array of folded stacks", () => {
    const profile = parseCpuProfileInput(JSON.stringify(["main;foo 1", "main;foo 3"]));
    expect(profile.sampleCount).toBe(4);
    expect(profile.hotSpots[0]).toMatchObject({ symbol: "foo", percentage: 100 });
  });

  it("rejects empty and malformed inputs", () => {
    expect(() => parseCpuProfileInput("   ")).toThrow(PerfError);
    expect(() => parseCpuProfileInput("{oops")).toThrow(PerfError);
    expect(() => parseCpuProfileInput("not folded stacks")).toThrow(PerfError);
  });
});