/**
 * Cross-runtime profile types
 *
 * Shared CPU, memory, off-CPU, lock, syscall and IO shapes.
 */

/** One hotspot row shared by CPU profiles */
export interface CpuHotSpot {
  symbol: string;
  percentage: number;
  selfPercentage?: number;
}

/** Generic CPU profile with folded stacks for flame graphs */
export interface CpuProfile {
  tool:
    | "perf"
    | "async-profiler"
    | "sample"
    | "py-spy"
    | "go-pprof"
    | "node-cpuprof"
    | "cdp"
    | "pprof-rs"
    | "cargo-flamegraph"
    | "dotnet-trace"
    | "rbspy"
    | "stackprof"
    | "phpspy"
    | "php-spx"
    | "xdebug";
  durationMs: number;
  sampleCount: number;
  foldedStacks: string[];
  hotSpots: CpuHotSpot[];
}

/** tracemalloc allocation tracking result */
export interface MemoryTrace {
  topAllocs: Array<{ location: string; sizeBytes: number; count: number }>;
  totalSizeBytes: number;
  peakBytes: number;
}

/** perf stat event counters for one measurement window */
export interface PerfEventCounters {
  durationMs: number;
  events: Array<{ name: string; value: number; unit?: string }>;
  taskClockMs?: number;
  contextSwitches?: number;
  cpuMigrations?: number;
  pageFaults?: number;
}

/** Native heap profile shared by massif / heaptrack / gperftools */
export interface MemoryProfile {
  tool:
    | "massif"
    | "heaptrack"
    | "gperftools"
    | "tracemalloc"
    | "memray"
    | "async-profiler"
    | "pprof-rs"
    | "dhat"
    | "dotnet-gcdump"
    | "sos-histo"
    | "php-spx"
    | "ruby-memory-profiler";
  peakBytes: number;
  topAllocs: Array<{ location: string; sizeBytes: number; count: number }>;
  timeline: Array<{ t: number; heapBytes: number; heapExtraBytes?: number }>;
}

/** Function-level call profile shared by callgrind / gprof */
export interface CallProfile {
  tool:
    | "callgrind"
    | "gprof"
    | "gperftools"
    | "criterion"
    | "ruby-prof"
    | "xhprof"
    | "php-spx"
    | "xdebug-trace";
  functions: Array<{ function: string; inclusiveMs: number; selfMs: number; calls: number }>;
}

/** Native memory error and leak summary from valgrind memcheck */
export interface NativeMemoryCheckResult {
  tool: "memcheck";
  errors: number;
  leaks: Array<{ sizeBytes: number; stack: string[] }>;
}

/** strace / ltrace / bpftrace summary */
export interface SyscallSummary {
  tool: "strace" | "ltrace" | "bpftrace";
  durationMs: number;
  calls: Array<{ syscall: string; count: number; errors: number; totalMs: number }>;
  totalCalls: number;
}

/** Off-CPU / wall-clock profile (async-profiler wall, perf off-cpu, fgprof) */
export interface OffCpuProfile {
  tool: "perf" | "async-profiler" | "fgprof" | "bcc";
  durationMs: number;
  totalOffCpuMs: number;
  hotSpots: Array<{ symbol: string; offCpuMs: number; percentage: number; waitReason?: string }>;
  foldedStacks: string[];
}

/** Lock contention / data-race profile */
export interface LockProfile {
  tool: "jstack" | "async-profiler" | "perf-lock" | "helgrind" | "drd";
  durationMs: number;
  contentions: Array<{ lock: string; owner?: string; waiters: number; totalWaitMs: number }>;
  deadlocks: string[][];
  races?: Array<{ location: string; kind: string }>;
}

/** perf sched report scheduler latency analysis */
export interface SchedulerAnalysis {
  tool: "perf";
  durationMs: number;
  tasks: Array<{
    task: string;
    runtimeMs: number;
    switches: number;
    migrations: number;
    avgDelayMs: number;
    maxDelayMs: number;
  }>;
}

/** perf annotate result: per-instruction/source percentage inside one function */
export interface AnnotateResult {
  tool: "perf";
  durationMs: number;
  dso?: string;
  event?: string;
  function?: string;
  sampleCount: number;
  lines: Array<{
    percentage: number;
    address?: string;
    instruction?: string;
    source?: string;
    sourceLine?: number;
  }>;
  sourceSummary: Array<{ file: string; line: number; percentage: number }>;
  hotSpots: Array<{ instruction: string; percentage: number; sourceLine?: number }>;
}

/** perf script export: raw event samples or folded stacks */
export interface ScriptExport {
  tool: "perf";
  durationMs: number;
  mode: "raw" | "folded";
  eventCount: number;
  sampleCount: number;
  foldedStacks: string[];
  events?: Array<{
    comm: string;
    pid: number;
    timeMs: number;
    period: number;
    event: string;
    stack: string[];
  }>;
}

/** perf trace syscall timeline (per-call events plus aggregation) */
export interface TraceTimeline {
  tool: "perf";
  durationMs: number;
  totalCalls: number;
  syscalls: Array<{
    syscall: string;
    count: number;
    errors: number;
    totalMs: number;
    avgMs: number;
  }>;
  events: Array<{
    timeMs: number;
    comm: string;
    pid: number;
    syscall: string;
    durationMs: number;
    result: string;
  }>;
}

/** Function-level trace produced by ftrace via trace-cmd */
export interface FunctionTrace {
  tool: "trace-cmd";
  tracer: "function" | "function_graph";
  durationMs: number;
  totalEvents: number;
  functions: Array<{
    name: string;
    calls: number;
    totalMs: number;
    selfMs: number;
  }>;
}

/** Process IO profile from /proc/<pid>/io plus syscall aggregation */
export interface IoProfile {
  durationMs: number;
  readBytes: number;
  writeBytes: number;
  syscallBreakdown: Array<{ name: string; count: number; totalMs: number }>;
  topFiles?: Array<{ path: string; readBytes: number; writeBytes: number }>;
}
