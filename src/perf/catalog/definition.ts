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

/** Platforms supported by a capability */
export type PerfPlatform = "linux" | "darwin" | "win32";

/** Prerequisites surfaced by doctor and capability listings */
export type PerfRequirement =
  | "ptrace"
  | "perf_event"
  | "cap_perfmon"
  | "cap_sys_ptrace"
  | "root"
  | "jdk"
  | "go-toolchain"
  | "python"
  | "node"
  | "dotnet-sdk"
  | "rust-toolchain"
  | "ruby"
  | "php"
  | "valgrind"
  | "gperftools"
  | "gprof"
  | "elfutils"
  | "perf"
  | "dotnet-dump"
  | "dotnet-trace"
  | "bcc"
  | "bpftrace"
  | "php-ext:xdebug"
  | "php-ext:spx"
  | "ruby-gem:vernier"
  | "ruby-gem:stackprof"
  | "python-pkg:memray"
  | "python-pkg:py-spy"
  | "python-pkg:viztracer"
  | "npm:clinic"
  | "npm:0x"
  | "jmh"
  | "benchmarkdotnet"
  | "benchstat";

/** Support level used by docs and capability listings */
export type PerfMaturity = "stable" | "experimental" | "external";

/**
 * Controlled result-kind vocabulary.
 *
 * `PerfCapability.outputKind` stays a string for backward compatibility;
 * the catalog test asserts every value is present in this list so new
 * capabilities cannot quietly invent a new result shape.
 */
export const PERF_RESULT_KINDS = [
  "BaselineResult",
  "BenchmarkResult",
  "C2cProfile",
  "CallProfile",
  "CheckupReport",
  "CommandResult",
  "ContinuousPushResult",
  "CpuDiffResult",
  "CpuProfile",
  "CpuProfileResult",
  "DiagnoseReport",
  "DoctorReport",
  "DotnetCounters",
  "EventLoopDelay",
  "GcAnalysisResult",
  "GcStats",
  "GoProfile",
  "GoProfile[]",
  "GoroutineDump",
  "HangAnalysisResult",
  "HeapDiffResult",
  "HeapSummary",
  "HistogramResult",
  "IoProfileResult",
  "JfrAnalysisResult",
  "JfrEventsResult",
  "JvmInfo",
  "LockAnalysisResult",
  "LockProfile",
  "MemoryProfile",
  "MemoryProfileResult",
  "MemoryTrace",
  "NativeMemory",
  "NativeMemoryCheckResult",
  "NodeCpuProfile",
  "NodeDiagnosticReport",
  "OffCpuProfile",
  "PerfArtifact",
  "PerfStat",
  "ProfilerOutput",
  "PyStackTrace[]",
  "SchedulerAnalysis",
  "SymbolQuality",
  "SymbolizedProfile",
  "SyscallSummary",
  "SystemSnapshot",
  "ThreadDump",
  "TraceAnalysisResult",
  "string[]",
] as const;

/** Result kind used by the catalog and recipe table */
export type PerfResultKind = (typeof PERF_RESULT_KINDS)[number];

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
  /** Platforms that can collect this capability (omit for all platforms) */
  platforms?: PerfPlatform[];
  /** Runtime and tool prerequisites surfaced by doctor */
  requires?: PerfRequirement[];
  /** Support level used by docs and capability listings */
  maturity?: PerfMaturity;
  /** Capability to try when the primary tool is unavailable */
  fallback?: string;
  /** Compatibility aliases */
  aliases?: string[];
  /** Recipe identifier shared with the tool recipe table */
  recipe?: string;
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
