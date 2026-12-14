/**
 * Node capabilities
 *
 * Auto-split from the former entries.ts data table.
 */

import type { PerfCapability } from "../definition.js";
import { DURATION, TOP } from "../options.js";

export const NODE_CAPABILITIES: readonly PerfCapability[] = [
  {
    name: "node.cpu",
    group: "language",
    description: "Node CPU sampling (CDP Profiler)",
    runtimes: ["js"],
    outputKind: "NodeCpuProfile",
    options: [DURATION],
    example: "dap perf run node.cpu --pid 3421 --duration 8s",
    implemented: true,
  },
  {
    name: "node.heap",
    group: "language",
    description: "Node heap snapshot (CDP HeapProfiler)",
    runtimes: ["js"],
    outputKind: "PerfArtifact",
    example: "dap perf run node.heap --pid 3421",
    implemented: true,
  },
  {
    name: "node.gc",
    group: "language",
    description:
      "Parse a Node --trace-gc log (prefer gc.sample --log for unified analysis)",
    runtimes: ["js"],
    outputKind: "GcStats",
    options: [{ flag: "--log", value: "<path>", description: "GC log file" }],
    example: "dap perf run node.gc --log trace-gc.log",
    implemented: true,
  },
  {
    name: "node.report",
    group: "language",
    description: "Node diagnostic report",
    runtimes: ["js"],
    outputKind: "NodeDiagnosticReport",
    example: "dap perf run node.report --pid 3421",
    implemented: true,
  },
  {
    name: "node.loop",
    group: "language",
    description: "Node event-loop delay via perf_hooks over CDP",
    runtimes: ["js"],
    outputKind: "EventLoopDelay",
    options: [DURATION],
    example: "dap perf run node.loop --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "node.snapshot",
    group: "language",
    description: "Node heap snapshot via signal",
    runtimes: ["js"],
    outputKind: "PerfArtifact",
    example: "dap perf run node.snapshot --pid 3421",
    implemented: true,
  },
  {
    name: "node.prof",
    group: "language",
    description: "V8 --prof report (node --prof-process)",
    runtimes: ["js"],
    outputKind: "CpuProfile",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Script to run under node --prof",
      },
      {
        flag: "--file",
        value: "<path>",
        description: "Existing node --prof-process text",
      },
    ],
    example: "dap perf run node.prof --command app.js",
    implemented: true,
    platforms: ["linux", "darwin", "win32"],
    requires: ["node"],
    fallback: "node.cpu",
  },
  {
    name: "node.heap.diff",
    group: "tool",
    description: "Diff two V8 heap snapshots for object growth",
    runtimes: ["js"],
    outputKind: "HeapDiffResult",
    options: [
      {
        flag: "--baseline-file",
        value: "<path>",
        description: "Baseline .heapsnapshot file",
      },
      {
        flag: "--file",
        value: "<path>",
        description: "Current .heapsnapshot file",
      },
      TOP,
    ],
    example:
      "dap perf run node.heap.diff --baseline-file base.heapsnapshot --file current.heapsnapshot",
    implemented: true,
    requires: ["node"],
    fallback: "node.heap",
  },
];
