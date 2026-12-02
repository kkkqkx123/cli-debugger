/**
 * Perf domain types
 *
 * Shared data model for performance analysis. The target model is kept
 * independent from debug protocol types so the perf domain can be used
 * with or without an active debug session.
 */

/** Runtime classification for a performance target */
export type PerfRuntime =
  | "jvm"
  | "go"
  | "python"
  | "js"
  | "rust"
  | "dotnet"
  | "ruby"
  | "php"
  | "native"
  | "unknown";

/** How a target was discovered */
export type PerfTargetSource = "pid" | "port" | "name" | "endpoint";

/** Production overhead level of a profiling tool */
export type PerfOverhead = "low" | "medium" | "high" | "stw";

/**
 * Optional hints supplied by a protocol client.
 *
 * A hint only carries information the client actually knows. Resolving the
 * PID, runtime and JDK home is the responsibility of TargetResolver.
 */
export interface PerfTargetHint {
  /** Port that can be reverse-mapped to a process (JDWP / debug adapter) */
  port?: number;
  /** PID already known by the client (daemon launch, dlv ProcessPid, DAP process event) */
  launchPid?: number;
  /** Node inspector / CDP port */
  cdpPort?: number;
  /** Go pprof endpoint */
  pprofEndpoint?: string;
  /** JMX / JFR streaming endpoint */
  jmxEndpoint?: string;
  /** dotnet-monitor HTTP endpoint */
  dotnetMonitorEndpoint?: string;
  /** Remote host, when the target is not on localhost */
  host?: string;
  /** Process name hint for platforms without a PID */
  name?: string;
  /** Runtime hint supplied by the protocol */
  runtime?: PerfRuntime;
  /** Hint source */
  source?: PerfTargetSource;
}

/** Fully resolved performance target */
export interface PerfTarget {
  pid: number;
  name?: string;
  runtime: PerfRuntime;
  /** Linux /proc/<pid>/stat field 22; used to detect PID reuse */
  startTime?: number;
  /** Process owner uid, used for attach permission checks */
  uid?: number;
  /** Container / namespace identifier when detectable */
  containerId?: string;
  /** JDK home used to select matching jmap / jstack / jstat binaries */
  jdkHome?: string;
  /** Go pprof endpoint */
  pprofEndpoint?: string;
  /** Node inspector / CDP endpoint */
  cdpEndpoint?: string;
  /** JMX / JFR streaming endpoint */
  jmxEndpoint?: string;
  /** dotnet-monitor HTTP endpoint */
  dotnetMonitorEndpoint?: string;
  /** SSH endpoint (ssh://user@host[:port]) for remote tool execution */
  sshEndpoint?: string;
  /** Python interpreter path */
  pythonPath?: string;
  /** Optional language label when several runtimes share one binary */
  language?: string;
  source: PerfTargetSource;
  /** Debug session associated with this target */
  sessionId?: string;
  /** True when the target is on a remote host (daemon / SSH) */
  remote?: boolean;
}

/** A file produced by a profiling tool */
export interface PerfArtifact {
  path: string;
  bytes: number;
}

/** Result of a single external command */
export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** True when output exceeded maxOutputBytes */
  truncated?: boolean;
  /** Files produced by the command */
  artifacts?: PerfArtifact[];
}

/** Lightweight per-process resource baseline */
export interface ProcessBaseline {
  pid: number;
  runtime: PerfRuntime;
  cpuPercent: number;
  rssBytes: number;
  pssBytes?: number;
  threadCount: number;
  ioReadBytes?: number;
  ioWriteBytes?: number;
  startTime?: number;
}

/** System-level snapshot (optionally scoped to a cgroup) */
export interface SystemSnapshot {
  timestamp: Date;
  cpuPercent: number;
  loadAvg: [number, number, number];
  memUsedBytes: number;
  memTotalBytes: number;
  swapUsedBytes?: number;
  cgroup?: {
    cpuQuota?: number;
    memoryCurrentBytes?: number;
    oomEvents?: number;
  };
}

/** JVM process listed by jps */
export interface JdkProcess {
  pid: number;
  mainClass?: string;
  args: string[];
  jdkHome?: string;
}

/** JVM heap configuration from VM.flags */
export interface HeapConfig {
  initial: number;
  max: number;
}

/** JVM heap usage from GC.heap_info */
export interface HeapUsage {
  used: number;
  committed: number;
}

/** One heap generation from jstat -gc */
export interface HeapGeneration {
  name: string;
  used: number;
  capacity: number;
}

/** GC collector info from VM.flags */
export interface GcConfig {
  collector: string;
  threads?: number;
}

/** JVM heap summary combining jcmd and jstat outputs */
export interface HeapSummary {
  vmVersion: string;
  heapConfig: HeapConfig;
  heapUsage: HeapUsage;
  generations: HeapGeneration[];
  gcConfig: GcConfig;
}

/** One row of a jmap -histo histogram */
export interface HistogramRow {
  className: string;
  instances: number;
  bytes: number;
}

/** Parsed jmap -histo / jcmd GC.class_histogram output */
export interface HistogramResult {
  rows: HistogramRow[];
  totalBytes: number;
  totalInstances: number;
  timestamp: Date;
  baseline?: HistogramResult;
}

/** One stack frame line from jstack */
export interface ThreadFrame {
  line: string;
}

/** Thread state classification from jstack */
export type ThreadState =
  "RUNNABLE" | "WAITING" | "TIMED_WAITING" | "BLOCKED" | "UNKNOWN";

/** One thread entry from jstack */
export interface ThreadEntry {
  name: string;
  id: string;
  state: ThreadState;
  native: boolean;
  frames: ThreadFrame[];
}

/** Parsed jstack -l output including deadlock section */
export interface ThreadDump {
  timestamp: Date;
  threads: ThreadEntry[];
  deadlocks: string[][];
}

/** One jstat -gc sample row */
export interface GcSample {
  timestamp: Date;
  /** Survivor 0 capacity in KB */
  s0c: number;
  /** Survivor 1 capacity in KB */
  s1c: number;
  /** Survivor 0 utilization in KB */
  s0u: number;
  /** Survivor 1 utilization in KB */
  s1u: number;
  /** Eden capacity in KB */
  ec: number;
  /** Eden utilization in KB */
  eu: number;
  /** Old capacity in KB */
  oc: number;
  /** Old utilization in KB */
  ou: number;
  /** Young GC count */
  ygc: number;
  /** Young GC time in seconds */
  ygct: number;
  /** Full GC count */
  fgc: number;
  /** Full GC time in seconds */
  fgct: number;
  /** Concurrent GC count */
  cgc: number;
  /** Concurrent GC time in seconds */
  cgct: number;
  /** Total GC time in seconds */
  gct: number;
  /** JVM uptime in seconds when -t is used */
  uptimeSecs?: number;
}

/** Aggregated GC statistics over a sampling window */
export interface GcStats {
  samples: GcSample[];
  avgMinorGcMs: number;
  avgMajorGcMs: number;
  totalGcCount: number;
  totalGcTimeMs: number;
}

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

/** One hotspot row from go tool pprof -top */
export interface GoHotSpot {
  flat: string;
  flatPercent: number;
  sumPercent: number;
  cum: string;
  cumPercent: number;
  function: string;
}

/** Parsed go tool pprof profile (cpu / heap / block / mutex) */
export interface GoProfile {
  kind: "cpu" | "heap" | "goroutine" | "block" | "mutex";
  durationMs: number;
  totalSamples: string;
  hotSpots: GoHotSpot[];
  profileFile?: string;
  foldedStacks: string[];
}

/** One goroutine entry from /debug/pprof/goroutine?debug=1/2 */
export interface GoroutineEntry {
  id: number;
  state: string;
  waitReason?: string;
  stack: string[];
}

/** Parsed goroutine dump */
export interface GoroutineDump {
  goroutines: GoroutineEntry[];
  total: number;
  timestamp: Date;
}

/** One py-spy stack frame */
export interface PyStackEntry {
  frame: string;
}

/** One py-spy thread dump entry */
export interface PyStackTrace {
  threadId: number;
  name: string;
  frames: PyStackEntry[];
}

/** Python CPU profile from py-spy record or cProfile */
export interface PythonProfile {
  tool: "py-spy" | "cProfile";
  durationMs: number;
  hotSpots: Array<{ function: string; totalMs: number; percentage: number }>;
  foldedStacks: string[];
}

/** tracemalloc allocation tracking result */
export interface MemoryTrace {
  topAllocs: Array<{ location: string; sizeBytes: number; count: number }>;
  totalSizeBytes: number;
  peakBytes: number;
}

/** One V8 cpuprofile node */
export interface NodeCpuNode {
  id: number;
  functionName: string;
  url: string;
  lineNumber: number;
  hitCount: number;
  children: number[];
}

/** Parsed V8 .cpuprofile JSON */
export interface NodeCpuProfile {
  nodes: NodeCpuNode[];
  samples: number[];
  timeDeltas: number[];
  startTime?: number;
  endTime?: number;
  foldedStacks: string[];
}

/** One Node --trace-gc event */
export interface GcEvent {
  timestamp: number;
  type: "Scavenge" | "MarkSweepCompact" | "IncrementalMarking" | "Other";
  pauseMs: number;
  heapBeforeMb: number;
  heapAfterMb: number;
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
  tool: "callgrind" | "gprof" | "gperftools" | "criterion" | "ruby-prof" | "xhprof" | "php-spx";
  functions: Array<{ function: string; inclusiveMs: number; selfMs: number; calls: number }>;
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

/** Process IO profile from /proc/<pid>/io plus syscall aggregation */
export interface IoProfile {
  durationMs: number;
  readBytes: number;
  writeBytes: number;
  syscallBreakdown: Array<{ name: string; count: number; totalMs: number }>;
  topFiles?: Array<{ path: string; readBytes: number; writeBytes: number }>;
}

/** JFR recording summary from jfr print --json */
export interface JfrSummary {
  file: string;
  durationMs: number;
  gc: { count: number; totalPauseMs: number; maxPauseMs: number };
  compilation: { totalMs: number; hotMethods: Array<{ method: string; compileMs: number }> };
  threads: { maxThreadCount: number; blockedEvents: number };
  exceptions: Array<{ type: string; count: number }>;
  locks?: LockProfile;
}

/** Go runtime/trace summary */
export interface TraceSummary {
  file: string;
  durationMs: number;
  goroutines: { max: number; created: number };
  scheduler: { runnableAvg: number; latencyP99Ms: number };
  gc: { count: number; totalPauseMs: number };
  blocking: Array<{ reason: string; totalMs: number }>;
}

/** Symbol quality for sampled profiles */
export interface SymbolQuality {
  totalSamples: number;
  unknownSamples: number;
  unknownRatio: number;
  hasDebugInfo: boolean;
}

/** One-shot native symbolization pipeline summary (post-processing only) */
export interface SymbolizationSummary {
  /** Always true when the pipeline ran, even when degraded */
  enabled: boolean;
  /** Unknown-frame ratio before symbolization */
  unknownBefore: number;
  /** Unknown-frame ratio after symbolization */
  unknownAfter: number;
  /** Improvement amplitude (unknownBefore - unknownAfter) */
  improvement: number;
  /** Number of addresses resolved to function names */
  resolvedCount: number;
  /** Number of addresses left unresolved */
  unresolvedCount: number;
  /** Number of unique addresses examined */
  totalAddresses: number;
  /** Symbol sources actually used, e.g. local:addr2line */
  sourcesUsed: string[];
  /** Binaries that were missing or stripped */
  missingBinaries: string[];
  /** Actionable next steps for remaining unknowns */
  suggestions: string[];
  /** Non-fatal failure reasons recorded during the pipeline */
  degradations: string[];
  /** Frames identified as JIT / generated code */
  jitFrames: number;
}

/** Node diagnostic report summary */
export interface NodeReportSummary {
  file: string;
  trigger: string;
  nodeVersion: string;
  heapUsedBytes: number;
  heapTotalBytes: number;
  eventLoopLagMs?: number;
}

/** A single checkup finding produced by the rule engine */
export interface Finding {
  severity: "info" | "warning" | "critical";
  code: string;
  message: string;
  detail?: string;
}

/** A capability skipped during checkup with reason and fix */
export interface Degradation {
  capability: string;
  reason: string;
  suggestion?: string;
}

/** Structured performancecheckup report (runtime-dispatched sections) */
export interface CheckupReport {
  target: PerfTarget;
  generatedAt: Date;
  sections: {
    process: ProcessBaseline;
    system?: SystemSnapshot;
    memory?: MemoryProfile | HistogramResult | GoProfile | NodeCpuProfile;
    threads?: ThreadDump | GoroutineDump | PyStackTrace[];
    gc?: GcStats | GcAnalysisResult;
    cpu?: CpuProfile;
    offCpu?: OffCpuProfile;
    jfr?: JfrSummary;
    lock?: LockProfile;
    io?: IoProfile;
  };
  findings: Finding[];
  degradations: Degradation[];
  ruleOverrides?: Record<string, { threshold?: number; severity?: Finding["severity"] }>[];
}

/** Result of cpuProfile composition */
export interface CpuProfileResult {
  profile: CpuProfile;
  hotSpots: Array<{ symbol: string; percentage: number }>;
  foldedFile?: string;
  reportFile?: string;
  /** Present only when the optional symbolization pipeline ran */
  symbolization?: SymbolizationSummary;
}

/** Result of cpuDiff composition */
export interface CpuDiffResult {
  added: Array<{ symbol: string; currentPercent: number }>;
  removed: Array<{ symbol: string; baselinePercent: number }>;
  changed: Array<{ symbol: string; deltaPercent: number }>;
  findings: Finding[];
}

/** Result of heapDiffAnalysis composition */
export interface HeapDiffResult {
  runtime: PerfRuntime;
  baseline: HistogramResult;
  current: HistogramResult;
  growth: Array<{ className: string; instancesDelta: number; bytesDelta: number; growthRate: number }>;
  findings: Finding[];
}

/** Result of memoryProfile composition */
export interface MemoryProfileResult {
  runtime: PerfRuntime;
  tool:
    | "jmap"
    | "pprof"
    | "tracemalloc"
    | "cdp-heap"
    | "massif"
    | "heaptrack"
    | "gperftools"
    | "pprof-rs"
    | "dhat"
    | "dotnet-gcdump"
    | "sos-histo"
    | "php-spx"
    | "ruby-memory-profiler";
  currentBytes: number;
  peakBytes: number;
  topAllocs: Array<{ location: string; bytes: number; count: number }>;
  timeline: Array<{ t: number; bytes: number }>;
  findings: Finding[];
}

/** Result of gcAnalysis composition */
export interface GcAnalysisResult {
  runtime: PerfRuntime;
  totalGcCount: number;
  totalPauseMs: number;
  avgPauseMs: number;
  maxPauseMs: number;
  pausePercent: number;
  findings: Finding[];
}

/** Result of jfrAnalysis composition */
export interface JfrAnalysisResult {
  summary: JfrSummary;
  findings: Finding[];
}

/** Result of traceAnalysis composition */
export interface TraceAnalysisResult {
  summary: TraceSummary;
  findings: Finding[];
}

/** Result of lockAnalysis composition */
export interface LockAnalysisResult {
  runtime: PerfRuntime;
  profile: LockProfile;
  findings: Finding[];
}

/** Result of ioProfile composition */
export interface IoProfileResult {
  profile: IoProfile;
  system?: SystemSnapshot;
  findings: Finding[];
}

/** Result of hangAnalysis composition */
export interface HangAnalysisResult {
  runtime: PerfRuntime;
  dumps: ThreadDump[];
  verdict: { kind: "deadlock" | "blocked" | "spinning" | "waiting" | "unknown"; confidence: number };
  blockedThreads: ThreadEntry[];
  spinningThreads: ThreadEntry[];
  findings: Finding[];
}

/** Result of baselineCompare composition */
export interface BaselineResult {
  capturedAt: Date;
  current: CheckupReport["sections"];
  baseline?: CheckupReport["sections"];
  diff?: {
    cpu?: CpuDiffResult;
    memory?: HeapDiffResult;
    gc?: { pauseDeltaMs: number; countDelta: number };
    system?: { rssDeltaBytes: number; cpuDeltaPercent: number };
  };
  findings: Finding[];
}
