/**
 * Perf capability catalog
 *
 * Canonical capability names (`<domain>.<action>`) used by `dap perf run`,
 * `dap perf list` and `dap perf agent`. The catalog is plain data so it can
 * be serialized to JSON or rendered as Markdown without importing the
 * analyzer implementation. Every entry points at the legacy flat command
 * that still works, so existing scripts keep running.
 */

import type { PerfRuntime } from "./types.js";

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

const DURATION: PerfCapabilityOption = {
  flag: "--duration",
  value: "<time>",
  description: "Sampling duration, e.g. 8000, 5s or 2m",
};

const TOP: PerfCapabilityOption = {
  flag: "--top",
  value: "<n>",
  description: "Number of rows to keep",
};

/** Canonical capability catalog */
export const PERF_CAPABILITIES: readonly PerfCapability[] = [
  // ─── CPU ────────────────────────────────────────────────────────────────
  {
    name: "cpu.profile",
    preferred: true,
    group: "cpu",
    description: "Cross-runtime on-CPU sampling profile",
    runtimes: "all",
    legacy: "cpu",
    outputKind: "CpuProfileResult",
    options: [
      DURATION,
      { flag: "--symbolize", description: "Post-process folded stacks with the native symbolization pipeline" },
      { flag: "--binary", value: "<path>", description: "Explicit unstripped binary for symbolization" },
      { flag: "--debuginfod-url", value: "<url>", description: "debuginfod server URL for system-library symbols" },
    ],
    example: "dap perf run cpu.profile --pid 3421 --duration 8s --symbolize",
    implemented: true,
  },
  {
    name: "cpu.stat",
    group: "cpu",
    description: "perf stat event counters",
    runtimes: "all",
    legacy: "cpu-stat",
    outputKind: "PerfStat",
    options: [DURATION],
    example: "dap perf run cpu.stat --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "cpu.offcpu",
    group: "cpu",
    description: "Off-CPU / wall-clock sampling",
    runtimes: "all",
    legacy: "off-cpu",
    outputKind: "OffCpuProfile",
    options: [DURATION],
    example: "dap perf run cpu.offcpu --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "cpu.c2c",
    group: "cpu",
    description: "False-sharing analysis (perf c2c)",
    runtimes: "all",
    legacy: "c2c",
    outputKind: "C2cProfile",
    options: [DURATION],
    example: "dap perf run cpu.c2c --pid 3421",
    implemented: true,
  },
  {
    name: "cpu.async",
    group: "cpu",
    description: "async-profiler sampling (JVM)",
    runtimes: ["jvm"],
    legacy: "async-cpu",
    outputKind: "CpuProfile",
    options: [
      DURATION,
      { flag: "--event", value: "<event>", description: "cpu, wall, alloc or lock" },
    ],
    example: "dap perf run cpu.async --pid 3421 --event wall --duration 5s",
    implemented: true,
  },

  // ─── Memory ─────────────────────────────────────────────────────────────
  {
    name: "mem.heap",
    group: "memory",
    description: "JVM heap summary plus histogram top",
    runtimes: ["jvm"],
    legacy: "heap",
    outputKind: "HeapSummary",
    example: "dap perf run mem.heap --pid 3421",
    implemented: true,
  },
  {
    name: "mem.histo",
    group: "memory",
    description: "JVM object histogram (jmap -histo)",
    runtimes: ["jvm"],
    legacy: "histo",
    outputKind: "HistogramResult",
    options: [
      { flag: "--live", description: "Trigger a full GC first (higher pause)" },
      TOP,
    ],
    example: "dap perf run mem.histo --pid 3421 --top 30",
    implemented: true,
  },
  {
    name: "mem.dump",
    group: "memory",
    description: "JVM heap dump (jmap -dump)",
    runtimes: ["jvm"],
    legacy: "dump",
    destructive: true,
    outputKind: "PerfArtifact",
    options: [{ flag: "--file", value: "<path>", description: "Heap dump destination" }],
    example: "dap perf run mem.dump --pid 3421 --allow-destructive --yes",
    implemented: true,
  },
  {
    name: "mem.diff",
    preferred: true,
    group: "memory",
    description: "Heap growth / leak analysis between two samples",
    runtimes: "all",
    legacy: "diff",
    outputKind: "HeapDiffResult",
    options: [
      { flag: "--interval", value: "<ms>", description: "Gap between samples" },
      TOP,
    ],
    example: "dap perf run mem.diff --pid 3421 --interval 10000",
    implemented: true,
  },
  {
    name: "mem.profile",
    preferred: true,
    group: "memory",
    description: "Cross-runtime memory profile",
    runtimes: "all",
    legacy: "memory",
    outputKind: "MemoryProfileResult",
    options: [
      DURATION,
      { flag: "--command", value: "<command...>", description: "Launch command for massif capture" },
    ],
    example: "dap perf run mem.profile --pid 3421",
    implemented: true,
  },

  // ─── Threads ────────────────────────────────────────────────────────────
  {
    name: "thread.dump",
    group: "thread",
    description: "Thread / stack dump",
    runtimes: ["jvm"],
    legacy: "threads",
    outputKind: "ThreadDump",
    options: [{ flag: "--only-deadlocks", description: "Only report deadlocks" }],
    example: "dap perf run thread.dump --pid 3421",
    implemented: true,
  },
  {
    name: "thread.hang",
    preferred: true,
    group: "thread",
    description: "Hang triage: deadlock, blocked or spinning",
    runtimes: "all",
    legacy: "hang",
    outputKind: "HangAnalysisResult",
    options: [
      { flag: "--samples", value: "<n>", description: "Number of dumps" },
      { flag: "--interval", value: "<ms>", description: "Gap between dumps" },
    ],
    example: "dap perf run thread.hang --pid 3421 --samples 3",
    implemented: true,
  },
  {
    name: "thread.lock",
    preferred: true,
    group: "thread",
    description: "Lock contention and race analysis",
    runtimes: "all",
    legacy: "lock",
    outputKind: "LockAnalysisResult",
    options: [
      DURATION,
      { flag: "--tool", value: "<tool>", description: "auto, jstack, async-profiler, perf-lock, helgrind or drd" },
      { flag: "--command", value: "<command...>", description: "Wrapped launch command for helgrind/drd" },
    ],
    example: "dap perf run thread.lock --pid 3421 --tool auto",
    implemented: true,
  },

  // ─── GC ─────────────────────────────────────────────────────────────────
  {
    name: "gc.sample",
    preferred: true,
    group: "gc",
    description: "GC / runtime statistics",
    runtimes: "all",
    legacy: "gc",
    outputKind: "GcAnalysisResult",
    options: [
      DURATION,
      { flag: "--interval", value: "<ms>", description: "Sample interval" },
      { flag: "--log", value: "<path>", description: "Existing --trace-gc log" },
    ],
    example: "dap perf run gc.sample --pid 3421 --interval 1000 --duration 15s",
    implemented: true,
  },
  {
    name: "gc.jfr",
    group: "gc",
    description: "JFR flight recording summary (local or remote JMX)",
    runtimes: ["jvm"],
    legacy: "jfr",
    outputKind: "JfrAnalysisResult",
    options: [
      DURATION,
      { flag: "--settings", value: "<profile>", description: "profile or default" },
    ],
    example: "dap perf run gc.jfr --pid 3421 --duration 15s",
    implemented: true,
  },

  // ─── Trace / IO / system ────────────────────────────────────────────────
  {
    name: "trace.run",
    preferred: true,
    group: "trace",
    description: "Execution trace analysis (Go runtime/trace, JFR)",
    runtimes: "all",
    legacy: "trace",
    outputKind: "TraceAnalysisResult",
    options: [
      DURATION,
      { flag: "--file", value: "<path>", description: "Existing trace file" },
    ],
    example: "dap perf run trace.run --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "io.profile",
    preferred: true,
    group: "io",
    description: "IO profile from /proc/<pid>/io plus syscall breakdown",
    runtimes: "all",
    legacy: "io",
    outputKind: "IoProfileResult",
    options: [DURATION, TOP],
    example: "dap perf run io.profile --pid 3421",
    implemented: true,
  },
  {
    name: "syscall.summary",
    group: "io",
    description: "System-call summary (strace -c)",
    runtimes: "all",
    legacy: "syscalls",
    outputKind: "SyscallSummary",
    options: [DURATION],
    example: "dap perf run syscall.summary --pid 3421",
    implemented: true,
  },
  {
    name: "system.snapshot",
    preferred: true,
    group: "system",
    description: "Process, system and cgroup snapshot",
    runtimes: "all",
    legacy: "system",
    outputKind: "SystemSnapshot",
    example: "dap perf run system.snapshot --pid 3421",
    implemented: true,
  },

  // ─── JVM runtime info ───────────────────────────────────────────────────
  {
    name: "vm.jinfo",
    group: "vm",
    description: "JVM flags and system properties (jinfo)",
    runtimes: ["jvm"],
    legacy: "jinfo",
    outputKind: "JvmInfo",
    example: "dap perf run vm.jinfo --pid 3421",
    implemented: true,
  },
  {
    name: "vm.nmt",
    group: "vm",
    description: "JVM native memory tracking",
    runtimes: ["jvm"],
    legacy: "nmt",
    outputKind: "NativeMemory",
    example: "dap perf run vm.nmt --pid 3421",
    implemented: true,
  },
  {
    name: "vm.jattach",
    group: "vm",
    description: "Container-friendly JVM commands via jattach",
    runtimes: ["jvm"],
    legacy: "jattach",
    outputKind: "CommandResult",
    options: [{ flag: "--cmd", value: "<command>", description: "jattach command (default threaddump)" }],
    example: "dap perf run vm.jattach --pid 3421 --cmd threaddump",
    implemented: true,
  },

  // ─── Diagnostics ────────────────────────────────────────────────────────
  {
    name: "doctor",
    preferred: true,
    group: "diagnostics",
    description: "Zero-sampling preflight for tools, permissions, endpoints and config",
    runtimes: "all",
    legacy: "doctor",
    outputKind: "DoctorReport",
    example: "dap perf run doctor --pid 3421",
    implemented: true,
  },
  {
    name: "checkup",
    preferred: true,
    group: "diagnostics",
    description: "Full performance checkup with findings",
    runtimes: "all",
    legacy: "checkup",
    outputKind: "CheckupReport",
    options: [DURATION],
    example: "dap perf run checkup --pid 3421",
    implemented: true,
  },
  {
    name: "baseline",
    group: "diagnostics",
    description: "Capture or diff a performance baseline",
    runtimes: "all",
    legacy: "baseline",
    outputKind: "BaselineResult",
    options: [
      { flag: "--capture", value: "<scope>", description: "full, cpu, memory, gc or system" },
      { flag: "--baseline-file", value: "<path>", description: "Existing baseline file" },
    ],
    example: "dap perf run baseline --pid 3421 --capture full",
    implemented: true,
  },
  {
    name: "diagnose",
    preferred: true,
    group: "diagnostics",
    description: "One-shot triage across cpu, memory, gc, hang, io and startup",
    runtimes: "all",
    outputKind: "DiagnoseReport",
    options: [
      { flag: "--scenario", value: "<scenario>", description: "auto, cpu-high, memory-leak, gc-pause, hang, io-slow or startup" },
      DURATION,
    ],
    example: "dap perf run diagnose --pid 3421 --scenario auto",
    implemented: true,
  },

  // ─── Go ─────────────────────────────────────────────────────────────────
  {
    name: "go.cpu",
    group: "language",
    description: "Go CPU profile (pprof)",
    runtimes: ["go"],
    legacy: "go-cpu",
    outputKind: "GoProfile",
    options: [DURATION],
    example: "dap perf run go.cpu --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "go.heap",
    group: "language",
    description: "Go heap profile (pprof)",
    runtimes: ["go"],
    legacy: "go-heap",
    outputKind: "GoProfile",
    example: "dap perf run go.heap --pid 3421",
    implemented: true,
  },
  {
    name: "go.goroutine",
    group: "language",
    description: "Go goroutine dump",
    runtimes: ["go"],
    legacy: "go-goroutine",
    outputKind: "GoroutineDump",
    example: "dap perf run go.goroutine --pid 3421",
    implemented: true,
  },
  {
    name: "go.trace",
    supersededBy: "trace.run",
    group: "language",
    description: "Go execution trace (runtime/trace, prefer trace.run for triage)",
    runtimes: ["go"],
    legacy: "go-trace",
    outputKind: "TraceAnalysisResult",
    options: [
      DURATION,
      { flag: "--file", value: "<path>", description: "Existing trace file" },
    ],
    example: "dap perf run go.trace --pid 3421",
    implemented: true,
  },
  {
    name: "go.bench",
    group: "language",
    description: "Go benchmark profiles (go test -bench)",
    runtimes: ["go"],
    legacy: "go-bench",
    outputKind: "GoBench",
    options: [
      { flag: "--command", value: "<command...>", description: "Package pattern wrapped into go test" },
      { flag: "--bench-time", value: "<time>", description: "Benchmark time, e.g. 10s" },
      { flag: "--profiles", value: "<list>", description: "cpu, mem, block, mutex" },
    ],
    example: "dap perf run go.bench --command ./... --bench-time 10s",
    implemented: true,
  },

  // ─── Python ─────────────────────────────────────────────────────────────
  {
    name: "python.dump",
    group: "language",
    description: "Python stack dump (py-spy)",
    runtimes: ["python"],
    legacy: "py-dump",
    outputKind: "PyStackTrace[]",
    example: "dap perf run python.dump --pid 3421",
    implemented: true,
  },
  {
    name: "python.record",
    group: "language",
    description: "Python CPU record (py-spy)",
    runtimes: ["python"],
    legacy: "py-record",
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
    legacy: "py-instrument",
    outputKind: "ProfilerOutput",
    options: [{ flag: "--command", value: "<command...>", description: "Command to wrap" }],
    example: "dap perf run python.instrument --command python app.py",
    implemented: true,
  },
  {
    name: "python.scalene",
    group: "language",
    description: "Python CPU and memory sampling (scalene)",
    runtimes: ["python"],
    legacy: "py-scalene",
    outputKind: "ProfilerOutput",
    options: [{ flag: "--command", value: "<command...>", description: "Command to wrap" }],
    example: "dap perf run python.scalene --command python app.py",
    implemented: true,
  },
  {
    name: "python.line",
    group: "language",
    description: "Python line-level hotspots (line_profiler)",
    runtimes: ["python"],
    legacy: "py-line",
    outputKind: "ProfilerOutput",
    options: [{ flag: "--command", value: "<command...>", description: "Command to wrap" }],
    example: "dap perf run python.line --command python app.py",
    implemented: true,
  },

  // ─── Node ───────────────────────────────────────────────────────────────
  {
    name: "node.cpu",
    group: "language",
    description: "Node CPU sampling (CDP Profiler)",
    runtimes: ["js"],
    legacy: "node-cpu",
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
    legacy: "node-heap",
    outputKind: "PerfArtifact",
    example: "dap perf run node.heap --pid 3421",
    implemented: true,
  },
  {
    name: "node.gc",
    group: "language",
    description: "Parse a Node --trace-gc log (prefer gc.sample --log for unified analysis)",
    runtimes: ["js"],
    legacy: "node-gc",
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
    legacy: "node-report",
    outputKind: "NodeDiagnosticReport",
    example: "dap perf run node.report --pid 3421",
    implemented: true,
  },
  {
    name: "node.loop",
    group: "language",
    description: "Node event-loop delay via perf_hooks over CDP",
    runtimes: ["js"],
    legacy: "node-loop",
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
    legacy: "node-snapshot",
    outputKind: "PerfArtifact",
    example: "dap perf run node.snapshot --pid 3421",
    implemented: true,
  },

  // ─── Rust ───────────────────────────────────────────────────────────────
  {
    name: "rust.cpu",
    group: "language",
    description: "Rust CPU profile (pprof-rs)",
    runtimes: ["rust"],
    legacy: "rust-cpu",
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
    legacy: "rust-heap",
    outputKind: "MemoryProfile",
    example: "dap perf run rust.heap --pid 3421",
    implemented: true,
  },
  {
    name: "rust.flame",
    group: "language",
    description: "Rust flame graph (cargo flamegraph)",
    runtimes: ["rust"],
    legacy: "rust-flame",
    outputKind: "PerfArtifact",
    options: [{ flag: "--out", value: "<path>", description: "SVG output file" }],
    example: "dap perf run rust.flame --pid 3421 --out flame.svg",
    implemented: true,
  },
  {
    name: "rust.bench",
    group: "language",
    description: "Rust benchmarks (cargo bench + criterion)",
    runtimes: ["rust"],
    legacy: "rust-bench",
    outputKind: "BenchmarkResult",
    options: [{ flag: "--dir", value: "<path>", description: "Cargo project directory" }],
    example: "dap perf run rust.bench --dir .",
    implemented: true,
  },

  // ─── .NET ───────────────────────────────────────────────────────────────
  {
    name: "dotnet.cpu",
    group: "language",
    description: "dotnet CPU profile (dotnet-trace speedscope)",
    runtimes: ["dotnet"],
    legacy: "dotnet-cpu",
    outputKind: "PerfArtifact",
    options: [DURATION],
    example: "dap perf run dotnet.cpu --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "dotnet.heap",
    group: "language",
    description: "dotnet object histogram (dotnet-dump + SOS)",
    runtimes: ["dotnet"],
    legacy: "dotnet-heap",
    destructive: true,
    outputKind: "HistogramResult",
    example: "dap perf run dotnet.heap --pid 3421 --allow-destructive --yes",
    implemented: true,
  },
  {
    name: "dotnet.gc",
    group: "language",
    description: "dotnet GC counters",
    runtimes: ["dotnet"],
    legacy: "dotnet-gc",
    outputKind: "GcStats",
    options: [DURATION],
    example: "dap perf run dotnet.gc --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "dotnet.threads",
    group: "language",
    description: "dotnet thread dump (dotnet-dump + SOS)",
    runtimes: ["dotnet"],
    legacy: "dotnet-threads",
    destructive: true,
    outputKind: "ThreadDump",
    example: "dap perf run dotnet.threads --pid 3421 --allow-destructive --yes",
    implemented: true,
  },
  {
    name: "dotnet.counters",
    group: "language",
    description: "dotnet runtime counters",
    runtimes: ["dotnet"],
    legacy: "dotnet-counters",
    outputKind: "DotnetCounters",
    options: [DURATION],
    example: "dap perf run dotnet.counters --pid 3421 --duration 5s",
    implemented: true,
  },
  {
    name: "dotnet.dump",
    group: "language",
    description: "dotnet process dump",
    runtimes: ["dotnet"],
    legacy: "dotnet-dump",
    destructive: true,
    outputKind: "PerfArtifact",
    options: [{ flag: "--output-file", value: "<path>", description: "Dump destination" }],
    example: "dap perf run dotnet.dump --pid 3421 --allow-destructive --yes",
    implemented: true,
  },

  // ─── Ruby ───────────────────────────────────────────────────────────────
  {
    name: "ruby.cpu",
    group: "language",
    description: "Ruby CPU profile (rbspy)",
    runtimes: ["ruby"],
    legacy: "ruby-cpu",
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
    legacy: "ruby-dump",
    outputKind: "PyStackTrace[]",
    example: "dap perf run ruby.dump --pid 3421",
    implemented: true,
  },
  {
    name: "ruby.memory",
    group: "language",
    description: "Ruby memory report (memory_profiler)",
    runtimes: ["ruby"],
    legacy: "ruby-memory",
    outputKind: "MemoryProfile",
    options: [{ flag: "--command", value: "<command...>", description: "Command to wrap" }],
    example: "dap perf run ruby.memory --command ruby app.rb",
    implemented: true,
  },
  {
    name: "ruby.instrument",
    group: "language",
    description: "Ruby launch-wrapped profilers",
    runtimes: ["ruby"],
    legacy: "ruby-instrument",
    outputKind: "ProfilerOutput",
    options: [
      { flag: "--command", value: "<command...>", description: "Command to wrap" },
      { flag: "--tool", value: "<tool>", description: "stackprof, ruby-prof or memory_profiler" },
      { flag: "--mode", value: "<mode>", description: "cpu, wall or object" },
      { flag: "--out", value: "<path>", description: "Profile output file" },
    ],
    example: "dap perf run ruby.instrument --command ruby app.rb --tool stackprof",
    implemented: true,
  },

  // ─── PHP ────────────────────────────────────────────────────────────────
  {
    name: "php.cpu",
    group: "language",
    description: "PHP CPU profile (phpspy, Xdebug fallback)",
    runtimes: ["php"],
    legacy: "php-cpu",
    outputKind: "CpuProfile",
    options: [
      DURATION,
      { flag: "--command", value: "<command...>", description: "PHP command for the Xdebug fallback" },
    ],
    example: "dap perf run php.cpu --pid 3421",
    implemented: true,
  },
  {
    name: "php.dump",
    group: "language",
    description: "PHP stack snapshot (phpspy)",
    runtimes: ["php"],
    legacy: "php-dump",
    outputKind: "PyStackTrace[]",
    example: "dap perf run php.dump --pid 3421",
    implemented: true,
  },
  {
    name: "php.memory",
    group: "language",
    description: "PHP memory profile (php-spx)",
    runtimes: ["php"],
    legacy: "php-memory",
    outputKind: "MemoryProfile",
    options: [
      { flag: "--command", value: "<command...>", description: "Command to wrap" },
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
    legacy: "php-xdebug",
    destructive: true,
    outputKind: "ProfilerOutput",
    options: [{ flag: "--command", value: "<command...>", description: "PHP command to profile" }],
    example: "dap perf run php.xdebug --command php app.php --allow-destructive --yes",
    implemented: true,
  },

  // ─── Native / tools ─────────────────────────────────────────────────────
  {
    name: "native.cachegrind",
    group: "tool",
    description: "Cache analysis (valgrind cachegrind)",
    runtimes: ["native"],
    legacy: "cachegrind",
    outputKind: "ProfilerOutput",
    options: [{ flag: "--command", value: "<command...>", description: "Command to wrap" }],
    example: "dap perf run native.cachegrind --command ./app",
    implemented: true,
  },
  {
    name: "native.helgrind",
    group: "tool",
    description: "Race and lock-order detection (valgrind helgrind)",
    runtimes: ["native"],
    legacy: "helgrind",
    outputKind: "ProfilerOutput",
    options: [{ flag: "--command", value: "<command...>", description: "Command to wrap" }],
    example: "dap perf run native.helgrind --command ./app",
    implemented: true,
  },
  {
    name: "native.symbols",
    group: "tool",
    description: "Symbol quality check for sampled profiles",
    runtimes: "all",
    legacy: "symbol-quality",
    outputKind: "SymbolQuality",
    example: "dap perf run native.symbols --pid 3421",
    implemented: true,
  },
  {
    name: "native.gdbstack",
    group: "tool",
    description: "Live stack capture via gdb batch mode",
    runtimes: "all",
    legacy: "gdb-stack",
    outputKind: "ThreadDump",
    example: "dap perf run native.gdbstack --pid 3421",
    implemented: true,
  },
  {
    name: "flame.render",
    group: "tool",
    description: "Render folded stacks to an SVG flame graph (delivery step, not sampling)",
    runtimes: "all",
    legacy: "flame",
    outputKind: "PerfArtifact",
    options: [
      { flag: "--folded", value: "<path>", description: "Folded-stacks input file" },
      { flag: "--out", value: "<path>", description: "SVG output file" },
    ],
    example: "dap perf run flame.render --folded cpu.folded --out cpu.svg",
    implemented: true,
  },
  {
    name: "speedscope.convert",
    group: "tool",
    description: "Convert folded stacks to speedscope JSON (delivery step, not sampling)",
    runtimes: "all",
    legacy: "speedscope",
    outputKind: "PerfArtifact",
    options: [
      { flag: "--folded", value: "<path>", description: "Folded-stacks input file" },
      { flag: "--out", value: "<path>", description: "speedscope JSON output file" },
    ],
    example: "dap perf run speedscope.convert --folded cpu.folded --out cpu.speedscope.json",
    implemented: true,
  },
  {
    name: "push.continuous",
    group: "tool",
    description: "Push folded stacks or pprof files to a collector",
    runtimes: "all",
    legacy: "push",
    outputKind: "ContinuousPushResult",
    options: [
      { flag: "--folded", value: "<path>", description: "Folded-stacks input file" },
      { flag: "--pprof", value: "<path>", description: "Raw pprof file" },
      { flag: "--url", value: "<url>", description: "Ingest URL for folded text" },
      { flag: "--server", value: "<address>", description: "Pyroscope / Alloy collector address" },
      { flag: "--name", value: "<name>", description: "Profile name" },
      { flag: "--app", value: "<name>", description: "Application name" },
    ],
    example: "dap perf run push.continuous --folded cpu.folded --server 127.0.0.1:4040",
    implemented: true,
  },
];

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

/** Look up a capability by canonical name (case-insensitive) */
export function getPerfCapability(name: string): PerfCapability | undefined {
  const normalized = name.trim().toLowerCase();
  return PERF_CAPABILITIES.find((entry) => entry.name === normalized);
}

/** Filter the catalog by group, runtime and recommendation */
export function filterPerfCapabilities(filter: {
  group?: string;
  runtime?: PerfRuntime;
  preferredOnly?: boolean;
} = {}): PerfCapability[] {
  return PERF_CAPABILITIES.filter((entry) => {
    if (filter.preferredOnly === true && entry.preferred !== true) {
      return false;
    }
    if (filter.group !== undefined && entry.group !== filter.group) {
      return false;
    }
    if (filter.runtime !== undefined) {
      if (entry.runtimes !== "all" && !entry.runtimes.includes(filter.runtime)) {
        return false;
      }
    }
    return true;
  });
}

/** Suggest catalog names close to an unknown input using simple prefix matching */
export function suggestPerfCapabilities(name: string, limit = 3): string[] {
  const needle = name.trim().toLowerCase();
  if (needle === "") {
    return [];
  }
  const scored = PERF_CAPABILITIES.map((entry) => {
    const candidate = entry.name.toLowerCase();
    let score = 0;
    if (candidate.startsWith(needle)) {
      score += 3;
    }
    if (candidate.includes(needle)) {
      score += 2;
    }
    if (needle.includes(candidate.split(".")[0] ?? "")) {
      score += 1;
    }
    const [domain] = needle.split(".");
    if (domain !== undefined && candidate.startsWith(`${domain}.`)) {
      score += 1;
    }
    return { name: entry.name, score };
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((entry) => entry.name);
}
