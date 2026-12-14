/**
 * Jvm capabilities
 *
 * Auto-split from the former entries.ts data table.
 */

import type { PerfCapability } from "../definition.js";
import { DURATION } from "../options.js";

export const JVM_CAPABILITIES: readonly PerfCapability[] = [
  {
    name: "jvm.jmh",
    group: "language",
    description: "JMH benchmark results (JSON/CSV export)",
    runtimes: ["jvm"],
    outputKind: "BenchmarkResult",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "JMH command to run",
      },
      {
        flag: "--file",
        value: "<path>",
        description: "Existing JMH JSON/CSV result",
      },
    ],
    example: "dap perf run jvm.jmh --command java -jar benchmarks.jar -wi 3",
    implemented: true,
    requires: ["jdk"],
  },
  {
    name: "jvm.jfr.events",
    group: "language",
    description: "JFR allocation, socket, lock and exception events",
    runtimes: ["jvm"],
    outputKind: "JfrEventsResult",
    options: [
      DURATION,
      { flag: "--file", value: "<path>", description: "Existing .jfr file" },
    ],
    example: "dap perf run jvm.jfr.events --file recording.jfr",
    implemented: true,
    requires: ["jdk"],
    fallback: "gc.jfr",
  },
];
