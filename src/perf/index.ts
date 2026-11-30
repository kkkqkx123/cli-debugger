/**
 * Perf domain entry point
 *
 * Importing this module registers the built-in tool definitions, mirroring
 * the protocol registry side effect in src/protocol/index.ts.
 */

import { getPerfTool, hasPerfTool, registerPerfTool } from "./registry.js";
import { createCommandTool } from "./tools/command-tool.js";
import type { CommandToolDefinition } from "./tools/command-tool.js";

export * from "./types.js";
export * from "./errors.js";
export * from "./interface.js";
export * from "./capability.js";
export * from "./registry.js";
export * from "./runner.js";
export * from "./daemon-runner.js";
export * from "./target.js";
export * from "./presets.js";
export * from "./tools/proc.js";
export * from "./tools/command-tool.js";
export * from "./tools/jdk.js";
export * from "./tools/go-pprof.js";
export * from "./tools/python.js";
export * from "./tools/node.js";
export * from "./parsers/jps.js";
export * from "./parsers/jmap-heap.js";
export * from "./parsers/jmap-histo.js";
export * from "./parsers/jstack.js";
export * from "./parsers/jstat.js";
export * from "./parsers/pprof.js";
export * from "./parsers/goroutine.js";
export * from "./parsers/pystack.js";
export * from "./parsers/pstats.js";
export * from "./parsers/node-cpuprofile.js";
export * from "./parsers/node-gc.js";
export * from "./parsers/perf-stat.js";
export * from "./parsers/perf-report.js";
export * from "./parsers/callgrind.js";
export * from "./parsers/cachegrind.js";
export * from "./parsers/helgrind.js";
export * from "./parsers/massif.js";
export * from "./parsers/heaptrack.js";
export * from "./parsers/perf-offcpu.js";
export * from "./parsers/system.js";
export * from "./parsers/strace-summary.js";
export * from "./parsers/jfr.js";
export * from "./parsers/go-trace.js";
export * from "./parsers/node-report.js";
export * from "./tools/perf.js";
export * from "./tools/valgrind.js";
export * from "./tools/syscall.js";
export * from "./tools/system.js";
export * from "./tools/jfr.js";
export * from "./tools/async-profiler.js";
export * from "./tools/go-trace.js";
export * from "./tools/node-report.js";
export * from "./api/prober.js";
export * from "./api/analyzer.js";
export * from "./api/heap.js";
export * from "./api/threads.js";
export * from "./api/gc.js";
export * from "./api/go.js";
export * from "./api/python.js";
export * from "./api/node.js";
export * from "./api/cpu.js";
export * from "./api/memory.js";
export * from "./api/syscall.js";
export * from "./api/jvm.js";
export * from "./api/go-trace.js";
export * from "./api/node-report.js";
export * from "./api/native.js";
export * from "./api/system.js";
export * from "./compose/index.js";
export * from "./report.js";
export * from "./security.js";
export * from "./remote.js";
export * from "./jmx/index.js";
export * from "./ssh-runner.js";
export * from "./continuous.js";
export * from "./visualize.js";

const JDK_PLATFORMS = ["linux", "darwin", "win32"];

const DEFAULT_TOOLS: CommandToolDefinition[] = [
  { name: "jps", platforms: JDK_PLATFORMS, overhead: "low" },
  {
    name: "jmap",
    platforms: JDK_PLATFORMS,
    overhead: "high",
    suggestions: ["Use a JDK matching the target JVM."],
  },
  {
    name: "jstack",
    platforms: JDK_PLATFORMS,
    overhead: "high",
    suggestions: ["Use a JDK matching the target JVM."],
  },
  { name: "jstat", platforms: JDK_PLATFORMS, overhead: "low" },
  { name: "jcmd", platforms: JDK_PLATFORMS, overhead: "medium" },
  { name: "jfr", platforms: JDK_PLATFORMS, overhead: "low" },
  {
    name: "async-profiler",
    executable: "asprof",
    platforms: ["linux", "darwin"],
    overhead: "medium",
    suggestions: [
      "Download async-profiler and set toolPaths['async-profiler'].",
    ],
  },
  {
    name: "perf",
    platforms: ["linux"],
    overhead: "medium",
    suggestions: ["Check kernel.perf_event_paranoid and CAP_PERFMON."],
  },
  {
    name: "valgrind",
    platforms: ["linux", "darwin"],
    overhead: "high",
  },
  { name: "heaptrack", platforms: ["linux"], overhead: "high" },
  { name: "strace", platforms: ["linux"], overhead: "high" },
  { name: "ltrace", platforms: ["linux"], overhead: "high" },
  { name: "bpftrace", platforms: ["linux"], overhead: "high" },
  { name: "go-pprof", executable: "go", overhead: "medium" },
  { name: "py-spy", overhead: "medium" },
  { name: "node-prof", executable: "node", overhead: "medium" },
  { name: "node-report", executable: "node", overhead: "medium" },
  {
    name: "system",
    executable: "pidstat",
    platforms: ["linux"],
    overhead: "low",
  },
];

for (const definition of DEFAULT_TOOLS) {
  if (!hasPerfTool(definition.name)) {
    registerPerfTool(definition.name, createCommandTool(definition));
  }
}

/** Check whether a built-in tool is registered */
export function isBuiltInPerfTool(name: string): boolean {
  return getPerfTool(name) !== undefined;
}
