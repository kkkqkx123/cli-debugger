/**
 * Ruby capabilities
 *
 * Auto-split from the former entries.ts data table.
 */

import type { PerfCapability } from "../definition.js";
import { DURATION } from "../options.js";

export const RUBY_CAPABILITIES: readonly PerfCapability[] = [
  {
    name: "ruby.cpu",
    group: "language",
    description: "Ruby CPU profile (rbspy)",
    runtimes: ["ruby"],
    outputKind: "CpuProfile",
    options: [DURATION],
    example: "dap perf run ruby.cpu --pid 3421 --duration 8s",
    implemented: true,
  },
  {
    name: "ruby.dump",
    group: "language",
    description: "Ruby stack dump (rbspy)",
    runtimes: ["ruby"],
    outputKind: "PyStackTrace[]",
    example: "dap perf run ruby.dump --pid 3421",
    implemented: true,
  },
  {
    name: "ruby.memory",
    group: "language",
    description: "Ruby memory report (memory_profiler)",
    runtimes: ["ruby"],
    outputKind: "MemoryProfile",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
    ],
    example: "dap perf run ruby.memory --command ruby app.rb",
    implemented: true,
  },
  {
    name: "ruby.instrument",
    group: "language",
    description: "Ruby launch-wrapped profilers",
    runtimes: ["ruby"],
    outputKind: "ProfilerOutput",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
      {
        flag: "--tool",
        value: "<tool>",
        description: "stackprof, ruby-prof or memory_profiler",
      },
      { flag: "--mode", value: "<mode>", description: "cpu, wall or object" },
      { flag: "--out", value: "<path>", description: "Profile output file" },
    ],
    example:
      "dap perf run ruby.instrument --command ruby app.rb --tool stackprof",
    implemented: true,
  },
  {
    name: "ruby.callgrind",
    group: "language",
    description: "Ruby call profile (ruby-prof callgrind)",
    runtimes: ["ruby"],
    outputKind: "CallProfile",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
      { flag: "--out", value: "<path>", description: "Callgrind output file" },
    ],
    example: "dap perf run ruby.callgrind --command ruby app.rb",
    implemented: true,
    platforms: ["linux", "darwin"],
    requires: ["ruby"],
    fallback: "ruby.cpu",
  },
];
