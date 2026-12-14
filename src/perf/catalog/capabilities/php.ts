/**
 * Php capabilities
 *
 * Auto-split from the former entries.ts data table.
 */

import type { PerfCapability } from "../definition.js";
import { DURATION } from "../options.js";

export const PHP_CAPABILITIES: readonly PerfCapability[] = [
  {
    name: "php.cpu",
    group: "language",
    description: "PHP CPU profile (phpspy, Xdebug fallback)",
    runtimes: ["php"],
    outputKind: "CpuProfile",
    options: [
      DURATION,
      {
        flag: "--command",
        value: "<command...>",
        description: "PHP command for the Xdebug fallback",
      },
    ],
    example: "dap perf run php.cpu --pid 3421",
    implemented: true,
  },
  {
    name: "php.dump",
    group: "language",
    description: "PHP stack snapshot (phpspy)",
    runtimes: ["php"],
    outputKind: "PyStackTrace[]",
    example: "dap perf run php.dump --pid 3421",
    implemented: true,
  },
  {
    name: "php.memory",
    group: "language",
    description: "PHP memory profile (php-spx)",
    runtimes: ["php"],
    outputKind: "MemoryProfile",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "Command to wrap",
      },
      { flag: "--out", value: "<dir>", description: "SPX data directory" },
    ],
    example: "dap perf run php.memory --command php app.php",
    implemented: true,
  },
  {
    name: "php.xdebug",
    group: "language",
    description: "PHP Xdebug profiler (cachegrind)",
    runtimes: ["php"],
    destructive: true,
    outputKind: "ProfilerOutput",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "PHP command to profile",
      },
    ],
    example:
      "dap perf run php.xdebug --command php app.php --allow-destructive --yes",
    implemented: true,
  },
  {
    name: "php.trace",
    group: "language",
    description: "PHP function trace (Xdebug trace mode)",
    runtimes: ["php"],
    destructive: true,
    outputKind: "CallProfile",
    options: [
      {
        flag: "--command",
        value: "<command...>",
        description: "PHP command to trace",
      },
      { flag: "--out", value: "<dir>", description: "Trace output directory" },
    ],
    example:
      "dap perf run php.trace --command php app.php --allow-destructive --yes",
    implemented: true,
    platforms: ["linux", "darwin", "win32"],
    requires: ["php", "php-ext:xdebug"],
    fallback: "php.xdebug",
  },
];
