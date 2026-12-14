/**
 * Go capabilities
 *
 * Auto-split from the former entries.ts data table.
 */

import type { PerfCapability } from "../definition.js";
import { DURATION, TOP } from "../options.js";

export const GO_CAPABILITIES: readonly PerfCapability[] = [
  {
    name: "go.cpu",
    group: "language",
    description: "Go CPU profile (pprof)",
    runtimes: ["go"],
    outputKind: "GoProfile",
    options: [DURATION],
    example: "dap perf run go.cpu --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "go.heap",
    group: "language",
    description: "Go heap profile (pprof)",
    runtimes: ["go"],
    outputKind: "GoProfile",
    example: "dap perf run go.heap --pid 3421",
    implemented: true,
  },
  {
    name: "go.goroutine",
    group: "language",
    description: "Go goroutine dump",
    runtimes: ["go"],
    outputKind: "GoroutineDump",
    example: "dap perf run go.goroutine --pid 3421",
    implemented: true,
  },
  {
    name: "go.block",
    group: "language",
    description: "Go blocking profile (pprof block)",
    runtimes: ["go"],
    outputKind: "GoProfile",
    example: "dap perf run go.block --pid 3421",
    implemented: true,
  },
  {
    name: "go.mutex",
    group: "language",
    description: "Go mutex profile (pprof mutex)",
    runtimes: ["go"],
    outputKind: "GoProfile",
    example: "dap perf run go.mutex --pid 3421",
    implemented: true,
  },
  {
    name: "go.trace",
    supersededBy: "trace.run",
    group: "language",
    description:
      "Go execution trace (runtime/trace, prefer trace.run for triage)",
    runtimes: ["go"],
    outputKind: "TraceAnalysisResult",
    options: [
      DURATION,
      { flag: "--file", value: "<path>", description: "Existing trace file" },
    ],
    example: "dap perf run go.trace --pid 3421",
    implemented: true,
  },
  {
    name: "go.bench",
    group: "language",
    description: "Go benchmark profiles (go test -bench)",
    runtimes: ["go"],
    outputKind: "GoProfile[]",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Package pattern wrapped into go test",
      },
      {
        flag: "--bench-time",
        value: "<time>",
        description: "Benchmark time, e.g. 10s",
      },
      {
        flag: "--profiles",
        value: "<list>",
        description: "cpu, mem, block, mutex",
      },
    ],
    example: "dap perf run go.bench --command ./... --bench-time 10s",
    implemented: true,
  },
  {
    name: "go.benchstat",
    group: "language",
    description: "Go benchmark statistics with benchstat fallback",
    runtimes: ["go"],
    outputKind: "BenchmarkResult",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Package pattern wrapped into go test",
      },
      {
        flag: "--bench-time",
        value: "<time>",
        description: "Benchmark time, e.g. 10s",
      },
    ],
    example: "dap perf run go.benchstat --command ./... --bench-time 10s",
    implemented: true,
    platforms: ["linux", "darwin", "win32"],
    requires: ["go-toolchain"],
    fallback: "go.bench",
  },
  {
    name: "go.gctrace",
    group: "language",
    description:
      "Go GC cycle statistics via GODEBUG=gctrace=1 (wraps any Go binary)",
    runtimes: ["go"],
    outputKind: "GcAnalysisResult",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Go program or executable to wrap",
      },
      {
        flag: "--gogc",
        value: "<percent>",
        description: "Override GOGC for the wrapped run",
      },
    ],
    example: "dap perf run go.gctrace --command ./app",
    implemented: true,
    platforms: ["linux", "darwin", "win32"],
    requires: ["go-toolchain"],
    fallback: "gc.sample",
  },
  {
    name: "go.pprof.diff",
    group: "tool",
    description:
      "Diff two Go pprof profiles (pprof -top text, folded or CpuProfile JSON)",
    runtimes: ["go"],
    outputKind: "CpuDiffResult",
    options: [
      {
        flag: "--baseline-file",
        value: "<path>",
        description: "Baseline pprof input",
      },
      { flag: "--file", value: "<path>", description: "Current pprof input" },
      TOP,
    ],
    example:
      "dap perf run go.pprof.diff --baseline-file base.top --file current.top",
    implemented: true,
    fallback: "profile.diff",
  },
];
