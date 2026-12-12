import { describe, it, expect } from "vitest";
import { parseBenchmarkResult } from "../../parsers/common/benchmark.js";
import { compareBenchmarkResults } from "../benchmark-compare.js";
import { PerfError } from "../../errors.js";

const NORMALIZED = JSON.stringify({
  tool: "benchstat",
  runtime: "go",
  benchmarks: [
    { name: "BenchmarkFoo", metrics: [{ name: "ns/op", value: 100 }, { name: "B/op", value: 8 }] },
    { name: "BenchmarkBar", metrics: [{ name: "ns/op", value: 200 }] },
  ],
});

describe("benchmark document parser", () => {
  it("parses a normalized BenchmarkResult", () => {
    const result = parseBenchmarkResult(NORMALIZED);
    expect(result.tool).toBe("benchstat");
    expect(result.runtime).toBe("go");
    expect(result.benchmarks).toHaveLength(2);
    expect(result.benchmarks[0]?.metrics[0]).toEqual({ name: "ns/op", value: 100 });
  });

  it("parses a JMH JSON array", () => {
    const result = parseBenchmarkResult(
      JSON.stringify([
        {
          benchmark: "com.example.Foo.bar",
          mode: "thrpt",
          primaryMetric: { score: 1234.5, scoreUnit: "ops/s" },
        },
      ]),
      { source: "jmh.json" },
    );
    expect(result.tool).toBe("jmh");
    expect(result.runtime).toBe("jvm");
    expect(result.benchmarks[0]).toMatchObject({
      name: "com.example.Foo.bar",
      metrics: [{ name: "score", value: 1234.5, unit: "ops/s" }],
    });
  });

  it("parses a benchmark map", () => {
    const result = parseBenchmarkResult(
      JSON.stringify({ benchmarks: { BenchmarkFoo: 12.5, BenchmarkBar: 20 } }),
    );
    expect(result.benchmarks.map((entry) => entry.name)).toEqual(["BenchmarkFoo", "BenchmarkBar"]);
    expect(result.benchmarks[0]?.metrics[0]).toEqual({ name: "score", value: 12.5 });
  });

  it("rejects empty and malformed documents", () => {
    expect(() => parseBenchmarkResult("   ")).toThrow(PerfError);
    expect(() => parseBenchmarkResult("{not json")).toThrow(PerfError);
    expect(() => parseBenchmarkResult(JSON.stringify({ benchmarks: [] }))).toThrow(PerfError);
  });
});

describe("benchmark comparison", () => {
  it("marks a lower-is-better metric regression", () => {
    const baseline = parseBenchmarkResult(NORMALIZED);
    const current = parseBenchmarkResult(
      JSON.stringify({
        runtime: "go",
        benchmarks: [
          { name: "BenchmarkFoo", metrics: [{ name: "ns/op", value: 150 }] },
          { name: "BenchmarkBar", metrics: [{ name: "ns/op", value: 200 }] },
        ],
      }),
    );
    const result = compareBenchmarkResults(baseline, current);
    const comparison = result.comparison?.find((entry) => entry.name === "BenchmarkFoo");
    expect(comparison).toMatchObject({ metric: "ns/op", deltaPercent: 50, verdict: "slower" });
    expect(result.findings?.some((finding) => finding.code === "BENCHMARK_REGRESSION")).toBe(true);
  });

  it("treats a higher score as an improvement", () => {
    const baseline = parseBenchmarkResult(
      JSON.stringify([{ benchmark: "Foo", primaryMetric: { score: 100, scoreUnit: "ops/s" } }]),
    );
    const current = parseBenchmarkResult(
      JSON.stringify([{ benchmark: "Foo", primaryMetric: { score: 130, scoreUnit: "ops/s" } }]),
    );
    const result = compareBenchmarkResults(baseline, current);
    expect(result.comparison?.[0]).toMatchObject({ deltaPercent: 30, verdict: "faster" });
    expect(result.findings?.some((finding) => finding.code === "BENCHMARK_IMPROVEMENT")).toBe(true);
  });

  it("keeps small deltas unchanged and records added/removed benchmarks", () => {
    const baseline = parseBenchmarkResult(
      JSON.stringify({ benchmarks: [{ name: "A", metrics: [{ name: "ns/op", value: 100 }] }] }),
    );
    const current = parseBenchmarkResult(
      JSON.stringify({
        benchmarks: [
          { name: "A", metrics: [{ name: "ns/op", value: 100.5 }] },
          { name: "B", metrics: [{ name: "ns/op", value: 10 }] },
        ],
      }),
    );
    const result = compareBenchmarkResults(baseline, current);
    expect(result.comparison?.[0]?.verdict).toBe("unchanged");
    expect(result.findings?.some((finding) => finding.code === "BENCHMARK_ADDED")).toBe(true);
    expect(result.findings?.some((finding) => finding.code === "BENCHMARK_REMOVED")).toBe(false);
  });

  it("reports benchmarks missing from the current run", () => {
    const baseline = parseBenchmarkResult(
      JSON.stringify({ benchmarks: [{ name: "A", metrics: [{ name: "ns/op", value: 100 }] }] }),
    );
    const current = parseBenchmarkResult(
      JSON.stringify({ benchmarks: [{ name: "B", metrics: [{ name: "ns/op", value: 100 }] }] }),
    );
    const result = compareBenchmarkResults(baseline, current);
    expect(result.findings?.some((finding) => finding.code === "BENCHMARK_REMOVED")).toBe(true);
  });
});