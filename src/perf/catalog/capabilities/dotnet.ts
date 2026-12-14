/**
 * Dotnet capabilities
 *
 * Auto-split from the former entries.ts data table.
 */

import type { PerfCapability } from "../definition.js";
import { DURATION, TOP } from "../options.js";

export const DOTNET_CAPABILITIES: readonly PerfCapability[] = [
  {
    name: "dotnet.cpu",
    group: "language",
    description: "dotnet CPU profile (dotnet-trace speedscope)",
    runtimes: ["dotnet"],
    outputKind: "PerfArtifact",
    options: [DURATION],
    example: "dap perf run dotnet.cpu --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "dotnet.heap",
    group: "language",
    description: "dotnet object histogram (dotnet-dump + SOS)",
    runtimes: ["dotnet"],
    destructive: true,
    outputKind: "HistogramResult",
    example: "dap perf run dotnet.heap --pid 3421 --allow-destructive --yes",
    implemented: true,
  },
  {
    name: "dotnet.gc",
    group: "language",
    description: "dotnet GC counters",
    runtimes: ["dotnet"],
    outputKind: "GcStats",
    options: [DURATION],
    example: "dap perf run dotnet.gc --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "dotnet.threads",
    group: "language",
    description: "dotnet thread dump (dotnet-dump + SOS)",
    runtimes: ["dotnet"],
    destructive: true,
    outputKind: "ThreadDump",
    example: "dap perf run dotnet.threads --pid 3421 --allow-destructive --yes",
    implemented: true,
  },
  {
    name: "dotnet.counters",
    group: "language",
    description: "dotnet runtime counters",
    runtimes: ["dotnet"],
    outputKind: "DotnetCounters",
    options: [DURATION],
    example: "dap perf run dotnet.counters --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "dotnet.dump",
    group: "language",
    description: "dotnet process dump",
    runtimes: ["dotnet"],
    destructive: true,
    outputKind: "PerfArtifact",
    options: [
      {
        flag: "--output-file",
        value: "<path>",
        description: "Dump destination",
      },
    ],
    example: "dap perf run dotnet.dump --pid 3421 --allow-destructive --yes",
    implemented: true,
  },
  {
    name: "dotnet.bench",
    group: "language",
    description: "BenchmarkDotNet results (JSON artifact or command run)",
    runtimes: ["dotnet"],
    outputKind: "BenchmarkResult",
    options: [
      {
        flag: "--file",
        value: "<path>",
        description: "BenchmarkDotNet JSON artifact",
      },
      {
        flag: "--command",
        value: "<command...>",
        description: "Benchmark suite command to run",
      },
    ],
    example: "dap perf run dotnet.bench --file results/Bench.json",
    implemented: true,
    requires: ["dotnet-sdk", "benchmarkdotnet"],
  },
  {
    name: "dotnet.gcdump.diff",
    group: "language",
    description: "Diff two dotnet-gcdump files for heap growth",
    runtimes: ["dotnet"],
    outputKind: "HeapDiffResult",
    options: [
      {
        flag: "--baseline-file",
        value: "<path>",
        description: "Baseline .gcdump file",
      },
      { flag: "--file", value: "<path>", description: "Current .gcdump file" },
      TOP,
    ],
    example:
      "dap perf run dotnet.gcdump.diff --baseline-file base.gcdump --file current.gcdump",
    implemented: true,
    requires: ["dotnet-sdk"],
    fallback: "dotnet.heap",
  },
  {
    name: "dotnet.sos",
    group: "language",
    description: "Run an SOS command against a dump file (dotnet-dump analyze)",
    runtimes: ["dotnet"],
    destructive: true,
    outputKind: "CommandResult",
    options: [
      { flag: "--file", value: "<path>", description: "Process dump file" },
      {
        flag: "--cmd",
        value: "<command>",
        description: "SOS command (default dumpheap -stat)",
      },
    ],
    example:
      "dap perf run dotnet.sos --file dump.dmp --cmd dumpheap -stat --allow-destructive --yes",
    implemented: true,
    requires: ["dotnet-dump"],
    fallback: "dotnet.heap",
  },
  {
    name: "dotnet.trace.providers",
    group: "language",
    description: "List dotnet-trace provider profiles",
    runtimes: ["dotnet"],
    outputKind: "string[]",
    example: "dap perf run dotnet.trace.providers",
    implemented: true,
    requires: ["dotnet-trace"],
  },
];
