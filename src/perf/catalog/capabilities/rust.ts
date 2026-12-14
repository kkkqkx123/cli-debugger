/**
 * Rust capabilities
 *
 * Auto-split from the former entries.ts data table.
 */

import type { PerfCapability } from "../definition.js";
import { DURATION } from "../options.js";

export const RUST_CAPABILITIES: readonly PerfCapability[] = [
  {
    name: "rust.cpu",
    group: "language",
    description: "Rust CPU profile (pprof-rs)",
    runtimes: ["rust"],
    outputKind: "CpuProfile",
    options: [DURATION],
    example: "dap perf run rust.cpu --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "rust.heap",
    group: "language",
    description: "Rust heap profile (pprof-rs)",
    runtimes: ["rust"],
    outputKind: "MemoryProfile",
    example: "dap perf run rust.heap --pid 3421",
    implemented: true,
  },
  {
    name: "rust.flame",
    group: "language",
    description: "Rust flame graph (cargo flamegraph)",
    runtimes: ["rust"],
    outputKind: "PerfArtifact",
    options: [
      { flag: "--out", value: "<path>", description: "SVG output file" },
    ],
    example: "dap perf run rust.flame --pid 3421 --out flame.svg",
    implemented: true,
  },
  {
    name: "rust.bench",
    group: "language",
    description: "Rust benchmarks (cargo bench + criterion)",
    runtimes: ["rust"],
    outputKind: "CallProfile",
    options: [
      {
        flag: "--dir",
        value: "<path>",
        description: "Cargo project directory",
      },
    ],
    example: "dap perf run rust.bench --dir .",
    implemented: true,
  },
];
