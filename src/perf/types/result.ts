import type { PerfRuntime, PerfTarget, ProcessBaseline, SystemSnapshot } from "./target.js";
import type { CpuProfile, IoProfile, LockProfile, MemoryProfile, OffCpuProfile } from "./profile.js";
import type { GoProfile, GoroutineDump, JfrSummary, NodeCpuProfile, PyStackTrace, SymbolizationSummary, TraceSummary } from "./lang.js";
import type { GcStats, HistogramResult, ThreadDump, ThreadEntry } from "./jvm.js";

/**
 * Composition result types
 *
 * Checkup, diff and analysis outcomes consumed by gates and reports.
 */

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
    | "memray"
    | "async-profiler"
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
