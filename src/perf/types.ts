/**
 * Perf domain types
 *
 * Shared data model for performance analysis. The target model is kept
 * independent from debug protocol types so the perf domain can be used
 * with or without an active debug session.
 */

/** Runtime classification for a performance target */
export type PerfRuntime = "jvm" | "go" | "python" | "js" | "native" | "unknown";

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
  /** Python interpreter path */
  pythonPath?: string;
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
    | "cdp";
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
