import type { LockProfile } from "./profile.js";

/**
 * Language runtime types
 *
 * Go, Python, Node, JFR, trace and symbolization payloads.
 */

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

/**
 * JFR event-level aggregation (allocations, socket IO, locks, exceptions)
 * produced by the jvm.jfr.events capability.
 */
export interface JfrEventsResult {
  file: string;
  durationMs: number;
  allocations: {
    totalBytes: number;
    events: number;
    topSites: Array<{ objectClass: string; bytes: number; count: number }>;
  };
  socketIo: {
    readBytes: number;
    writeBytes: number;
    events: number;
    top: Array<{ host: string; readBytes: number; writeBytes: number }>;
  };
  locks: {
    events: number;
    totalWaitMs: number;
    top: Array<{ address: string; waitMs: number; waiters: number }>;
  };
  exceptions: Array<{ type: string; count: number }>;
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
