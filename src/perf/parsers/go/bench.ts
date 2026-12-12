/**
 * `go test -bench` output parser
 *
 * Converts benchmark rows into the shared BenchmarkResult shape. repeated
 * rows for one benchmark (from -count) are reduced to their median sample.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { BenchmarkEntry, BenchmarkMetric, BenchmarkResult } from "../../types/index.js";

const BENCH_ROW =
  /^(Benchmark\S+?)(?:-\d+)?\s+(\d+)\s+([\d.]+)\s+ns\/op(?:\s+([\d.]+)\s+B\/op)?(?:\s+([\d.]+)\s+allocs\/op)?/;

interface Samples {
  nsPerOp: number[];
  bytesPerOp: number[];
  allocsPerOp: number[];
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[middle] ?? 0;
  }
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Parse go test benchmark output into a BenchmarkResult */
export function parseGoBench(text: string, source = "go test -bench output"): BenchmarkResult {
  const samples = new Map<string, Samples>();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("Benchmark")) {
      continue;
    }
    const match = BENCH_ROW.exec(line);
    if (match === null) {
      continue;
    }
    const name = (match[1] ?? "").trim();
    const ns = Number.parseFloat(match[3] ?? "");
    if (name === "" || !Number.isFinite(ns)) {
      continue;
    }
    const current = samples.get(name) ?? { nsPerOp: [], bytesPerOp: [], allocsPerOp: [] };
    current.nsPerOp.push(ns);
    const bytes = Number.parseFloat(match[4] ?? "");
    if (Number.isFinite(bytes)) {
      current.bytesPerOp.push(bytes);
    }
    const allocs = Number.parseFloat(match[5] ?? "");
    if (Number.isFinite(allocs)) {
      current.allocsPerOp.push(allocs);
    }
    samples.set(name, current);
  }

  if (samples.size === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No benchmark rows found in ${source}`,
      [
        "Run `go test -run=^$ -bench=. -benchmem ./...` and pass its stdout.",
        "Check that the package actually contains Benchmark functions.",
      ],
    );
  }

  const benchmarks: BenchmarkEntry[] = [...samples.entries()].map(([name, values]) => {
    const metrics: BenchmarkMetric[] = [
      { name: "ns/op", value: median(values.nsPerOp), unit: "ns/op" },
    ];
    if (values.bytesPerOp.length > 0) {
      metrics.push({ name: "B/op", value: median(values.bytesPerOp), unit: "B/op" });
    }
    if (values.allocsPerOp.length > 0) {
      metrics.push({ name: "allocs/op", value: median(values.allocsPerOp), unit: "allocs/op" });
    }
    return {
      name,
      metrics,
      samples: values.nsPerOp,
    };
  });

  return {
    tool: "go-bench",
    runtime: "go",
    benchmarks,
  };
}