/**
 * Python capabilities
 *
 * Auto-split from the former entries.ts data table.
 */

import type { PerfCapability } from "../definition.js";
import { DURATION } from "../options.js";

export const PYTHON_CAPABILITIES: readonly PerfCapability[] = [
  {
    name: "python.dump",
    group: "language",
    description: "Python stack dump (py-spy)",
    runtimes: ["python"],
    outputKind: "PyStackTrace[]",
    example: "dap perf run python.dump --pid 3421",
    implemented: true,
  },
  {
    name: "python.record",
    group: "language",
    description: "Python CPU record (py-spy)",
    runtimes: ["python"],
    outputKind: "CpuProfile",
    options: [DURATION],
    example: "dap perf run python.record --pid 3421 --duration 8s",
    implemented: true,
  },
  {
    name: "python.instrument",
    group: "language",
    description: "Python low-overhead sampling (pyinstrument)",
    runtimes: ["python"],
    outputKind: "ProfilerOutput",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
    ],
    example: "dap perf run python.instrument --command python app.py",
    implemented: true,
  },
  {
    name: "python.scalene",
    group: "language",
    description: "Python CPU and memory sampling (scalene)",
    runtimes: ["python"],
    outputKind: "ProfilerOutput",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
    ],
    example: "dap perf run python.scalene --command python app.py",
    implemented: true,
  },
  {
    name: "python.line",
    group: "language",
    description: "Python line-level hotspots (line_profiler)",
    runtimes: ["python"],
    outputKind: "ProfilerOutput",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
    ],
    example: "dap perf run python.line --command python app.py",
    implemented: true,
  },
  {
    name: "python.viztracer",
    group: "language",
    description: "Python timeline trace (viztracer)",
    runtimes: ["python"],
    outputKind: "PerfArtifact",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
      {
        flag: "--out",
        value: "<path>",
        description: "viztracer JSON output file",
      },
    ],
    example: "dap perf run python.viztracer --command python app.py",
    implemented: true,
    platforms: ["linux", "darwin", "win32"],
    requires: ["python", "python-pkg:viztracer"],
    fallback: "python.record",
  },
  {
    name: "python.memray",
    group: "language",
    description: "Python object-level allocation profile (memray)",
    runtimes: ["python"],
    outputKind: "MemoryProfile",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
      {
        flag: "--file",
        value: "<path>",
        description: "Existing memray flamegraph JSON",
      },
      {
        flag: "--out",
        value: "<path>",
        description: "memray JSON output file",
      },
    ],
    example: "dap perf run python.memray --command python app.py",
    implemented: true,
    platforms: ["linux", "darwin"],
    requires: ["python", "python-pkg:memray"],
    fallback: "python.record",
  },
  {
    name: "python.tracemalloc",
    group: "language",
    description: "Python allocation snapshot via stdlib tracemalloc",
    runtimes: ["python"],
    outputKind: "MemoryTrace",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
      {
        flag: "--out",
        value: "<path>",
        description: "Snapshot JSON output file",
      },
    ],
    example: "dap perf run python.tracemalloc --command python app.py",
    implemented: true,
    platforms: ["linux", "darwin", "win32"],
    requires: ["python"],
    fallback: "mem.profile",
  },
  {
    name: "python.gc",
    group: "language",
    description:
      "Python GC generation counters and live-object census (stdlib gc)",
    runtimes: ["python"],
    outputKind: "GcAnalysisResult",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
    ],
    example: "dap perf run python.gc --command python app.py",
    implemented: true,
    platforms: ["linux", "darwin", "win32"],
    requires: ["python"],
    fallback: "gc.sample",
  },
];
