/**
 * Built-in tool registration
 *
 * Default command-backed tool definitions registered on entry import.
 */

import { getPerfTool, hasPerfTool, registerPerfTool } from "../registry.js";
import { createCommandTool } from "./command-tool.js";
import type { CommandToolDefinition } from "./command-tool.js";

const JDK_PLATFORMS = ["linux", "darwin", "win32"];

/** Built-in tool definitions; security.ts overhead levels must stay aligned */
export const DEFAULT_TOOLS: CommandToolDefinition[] = [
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
    name: "trace-cmd",
    platforms: ["linux"],
    overhead: "high",
    suggestions: [
      "Install trace-cmd (e.g. apt install trace-cmd) and mount tracefs.",
    ],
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
  { name: "go-pprof", executable: "go", overhead: "low" },
  { name: "py-spy", overhead: "medium" },
  {
    name: "viztracer",
    platforms: ["linux", "darwin", "win32"],
    overhead: "medium",
    suggestions: ["Install viztracer with pip install viztracer."],
  },
  { name: "node-prof", executable: "node", overhead: "medium" },
  { name: "node-report", executable: "node", overhead: "medium" },
  {
    name: "system",
    executable: "pidstat",
    platforms: ["linux"],
    overhead: "low",
  },
  {
    name: "cargo",
    platforms: ["linux", "darwin", "win32"],
    overhead: "medium",
    suggestions: ["Install the Rust toolchain and cargo-flamegraph."],
  },
  {
    name: "dotnet-trace",
    platforms: ["linux", "darwin", "win32"],
    overhead: "low",
    suggestions: ['Install it with dotnet tool install -g dotnet-trace.'],
  },
  {
    name: "dotnet-counters",
    platforms: ["linux", "darwin", "win32"],
    overhead: "low",
    suggestions: ['Install it with dotnet tool install -g dotnet-counters.'],
  },
  {
    name: "dotnet-dump",
    platforms: ["linux", "darwin", "win32"],
    overhead: "high",
    suggestions: ['Install it with dotnet tool install -g dotnet-dump.'],
  },
  {
    name: "dotnet-gcdump",
    platforms: ["linux", "darwin", "win32"],
    overhead: "high",
    suggestions: ['Install it with dotnet tool install -g dotnet-gcdump.'],
  },
  {
    name: "rbspy",
    platforms: ["linux", "darwin"],
    overhead: "medium",
    suggestions: ["Install rbspy and grant CAP_SYS_PTRACE for attach."],
  },
  {
    name: "stackprof",
    platforms: ["linux", "darwin"],
    overhead: "medium",
    suggestions: ["Install stackprof with gem install stackprof."],
  },
  {
    name: "ruby-prof",
    platforms: ["linux", "darwin"],
    overhead: "medium",
    suggestions: ["Install ruby-prof with gem install ruby-prof."],
  },
  {
    name: "memory_profiler",
    platforms: ["linux", "darwin"],
    overhead: "medium",
    suggestions: ["Install memory_profiler with gem install memory_profiler."],
  },
  {
    name: "phpspy",
    platforms: ["linux"],
    overhead: "medium",
    suggestions: ["Install phpspy and grant CAP_SYS_PTRACE for attach."],
  },
  { name: "addr2line", platforms: ["linux"], overhead: "low" },
  { name: "llvm-symbolizer", overhead: "low" },
  { name: "eu-addr2line", platforms: ["linux"], overhead: "low" },
  { name: "debuginfod-find", platforms: ["linux"], overhead: "low" },
  {
    name: "memray",
    platforms: ["linux", "darwin"],
    overhead: "medium",
    suggestions: ["Install memray with pip install memray."],
  },
  {
    name: "xdebug",
    executable: "php",
    platforms: ["linux", "darwin", "win32"],
    overhead: "high",
    suggestions: ["Enable the Xdebug extension with xdebug.mode=trace."],
  },
  { name: "gprof", platforms: ["linux"], overhead: "low" },
  { name: "eu-stack", platforms: ["linux"], overhead: "low" },
  { name: "pstack", platforms: ["linux"], overhead: "low" },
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
