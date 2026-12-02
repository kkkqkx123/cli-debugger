/**
 * JVM domain types
 *
 * Heap, GC and thread dump model for HotSpot-based runtimes.
 */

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
