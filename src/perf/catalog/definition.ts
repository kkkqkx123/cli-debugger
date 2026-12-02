/**
 * Capability definition
 *
 * Canonical names and groups for perf capabilities.
 */

import type { PerfRuntime } from "../types/index.js";

/** Capability grouping used for help output and filtering */
export type PerfCapabilityGroup =
  | "cpu"
  | "memory"
  | "thread"
  | "gc"
  | "trace"
  | "io"
  | "system"
  | "vm"
  | "diagnostics"
  | "language"
  | "tool";

/** A capability-specific option beyond the shared target flags */
export interface PerfCapabilityOption {
  flag: string;
  description: string;
  value?: string;
}

/** Metadata for a canonical perf capability */
export interface PerfCapability {
  /** Canonical name, e.g. `cpu.profile` */
  name: string;
  group: PerfCapabilityGroup;
  description: string;
  /** Supported runtimes, or "all" for cross-runtime capabilities */
  runtimes: PerfRuntime[] | "all";
  /** Equivalent legacy flat command, when one exists */
  legacy?: string;
  /** Whether the capability needs --allow-destructive and --yes */
  destructive?: boolean;
  /** Human-readable shape of the result */
  outputKind: string;
  /** Extra flags accepted by `dap perf run <capability>` */
  options?: PerfCapabilityOption[];
  /** Copy-paste example */
  example: string;
  /** Whether `dap perf run` can dispatch this capability today */
  implemented: boolean;
  /** Generic entry recommended first; language entries stay for exclusive tools */
  preferred?: boolean;
  /** Canonical capability to use instead when this entry overlaps it */
  supersededBy?: string;
}

/** Group labels used in help / list output */
export const PERF_CAPABILITY_GROUPS: readonly PerfCapabilityGroup[] = [
  "diagnostics",
  "cpu",
  "memory",
  "thread",
  "gc",
  "trace",
  "io",
  "system",
  "vm",
  "language",
  "tool",
];
