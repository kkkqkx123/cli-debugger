/**
 * PerfAnalyzer facade
 *
 * Aggregates every atomic profiler plus the compose namespace. Language
 * selection is by PerfTarget.runtime; compose.* dispatches automatically.
 */

import type { PerfConfig } from "../../types/config.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { mergePerfConfig, resolvePerfConfig } from "../presets.js";
import { TargetResolver } from "../target/index.js";
import type { PerfTargetHint } from "../types/index.js";
import { baselineCompare } from "../compose/baseline.js";
import type { BaselineComposeOptions } from "../compose/baseline.js";
import { performanceCheckup } from "../compose/checkup/index.js";
import type { CheckupOptions } from "../compose/checkup/index.js";
import { cpuDiff } from "../compose/cpu-diff.js";
import type { CpuDiffOptions } from "../compose/cpu-diff.js";
import { cpuProfile } from "../compose/cpu-profile.js";
import type { CpuProfileComposeOptions } from "../compose/cpu-profile.js";
import { gcAnalysis } from "../compose/gc-analysis.js";
import type { GcAnalysisComposeOptions } from "../compose/gc-analysis.js";
import { hangAnalysis } from "../compose/hang.js";
import type { HangAnalysisComposeOptions } from "../compose/hang.js";
import { heapDiffAnalysis } from "../compose/heap-diff.js";
import type { HeapDiffOptions } from "../compose/heap-diff.js";
import { ioProfile } from "../compose/io.js";
import type { IoProfileComposeOptions } from "../compose/io.js";
import { jfrAnalysis } from "../compose/jfr-analysis.js";
import type { JfrAnalysisComposeOptions } from "../compose/jfr-analysis.js";
import { lockAnalysis } from "../compose/lock.js";
import type { LockAnalysisComposeOptions } from "../compose/lock.js";
import { memoryProfile } from "../compose/memory-profile.js";
import type { MemoryProfileComposeOptions } from "../compose/memory-profile.js";
import { traceAnalysis } from "../compose/trace-analysis.js";
import type { TraceAnalysisComposeOptions } from "../compose/trace-analysis.js";
import type {
  BaselineResult,
  CheckupReport,
  CpuDiffResult,
  CpuProfile,
  CpuProfileResult,
  GcAnalysisResult,
  HangAnalysisResult,
  HeapDiffResult,
  IoProfileResult,
  JfrAnalysisResult,
  LockAnalysisResult,
  MemoryProfileResult,
  PerfTarget,
  TraceAnalysisResult,
} from "../types/index.js";
import { CpuProfiler } from "./cpu.js";
import { GcMonitor } from "./gc.js";
import { GoProfiler } from "../profilers/go.js";
import { GoTraceProfiler } from "../profilers/go-trace.js";
import { HeapAnalyzer } from "./heap.js";
import { JvmProfiler } from "../profilers/jvm.js";
import { MemoryAnalyzer } from "./memory.js";
import { NativeProfiler } from "./native/index.js";
import { NodeDiagnostics } from "../profilers/node-report.js";
import { NodeProfiler } from "../profilers/node.js";
import { PerfProber } from "./prober.js";
import { PythonProfiler } from "../profilers/python.js";
import { RustProfiler } from "../profilers/rust.js";
import { DotnetProfiler } from "../profilers/dotnet.js";
import { RubyProfiler } from "../profilers/ruby.js";
import { PhpProfiler } from "../profilers/php.js";
import { SyscallTracer } from "./syscall.js";
import { SystemProbe } from "./system.js";
import { ThreadDumper } from "./threads.js";
import { PerfReporter } from "../output/report.js";

/** Options for createPerfAnalyzer */
export interface PerfAnalyzerOptions {
  config?: Partial<PerfConfig>;
  /** Hint callback used by probe.currentTarget() */
  resolveTargetHint?: () => Promise<PerfTargetHint | null>;
  sessionId?: string;
  /** Inject a resolver (tests / daemon) */
  resolver?: TargetResolver;
  /** Command runner override for daemon / SSH execution */
  runner?: ExternalCommandRunner;
}

/** Performance analysis facade */
export class PerfAnalyzer {
  config: PerfConfig;
  probe: PerfProber;
  cpu!: CpuProfiler;
  heap!: HeapAnalyzer;
  threads!: ThreadDumper;
  gc!: GcMonitor;
  jvm!: JvmProfiler;
  go!: GoProfiler;
  goTrace!: GoTraceProfiler;
  python!: PythonProfiler;
  rust!: RustProfiler;
  dotnet!: DotnetProfiler;
  ruby!: RubyProfiler;
  php!: PhpProfiler;
  node!: NodeProfiler;
  nodeDiagnostics!: NodeDiagnostics;
  memory!: MemoryAnalyzer;
  native!: NativeProfiler;
  syscall!: SyscallTracer;
  system!: SystemProbe;
  report!: PerfReporter;
  readonly compose: {
    checkup: (target: PerfTarget, options?: CheckupOptions) => Promise<CheckupReport>;
    cpuProfile: (target: PerfTarget, options?: CpuProfileComposeOptions) => Promise<CpuProfileResult>;
    cpuDiff: (baseline: CpuProfile, current: CpuProfile, options?: CpuDiffOptions) => Promise<CpuDiffResult>;
    heapDiff: (target: PerfTarget, options?: HeapDiffOptions) => Promise<HeapDiffResult>;
    memoryProfile: (target: PerfTarget, options?: MemoryProfileComposeOptions) => Promise<MemoryProfileResult>;
    gcAnalysis: (target: PerfTarget, options?: GcAnalysisComposeOptions) => Promise<GcAnalysisResult>;
    jfrAnalysis: (target: PerfTarget, options?: JfrAnalysisComposeOptions) => Promise<JfrAnalysisResult>;
    traceAnalysis: (target: PerfTarget, options?: TraceAnalysisComposeOptions) => Promise<TraceAnalysisResult>;
    lock: (target: PerfTarget, options?: LockAnalysisComposeOptions) => Promise<LockAnalysisResult>;
    ioProfile: (target: PerfTarget, options?: IoProfileComposeOptions) => Promise<IoProfileResult>;
    hang: (target: PerfTarget, options?: HangAnalysisComposeOptions) => Promise<HangAnalysisResult>;
    baseline: (target: PerfTarget, options?: BaselineComposeOptions) => Promise<BaselineResult>;
  };
  private readonly resolveTargetHint:
    (() => Promise<PerfTargetHint | null>) | undefined;
  private readonly sessionId: string | undefined;
  private readonly resolverOverride: TargetResolver | undefined;
  private readonly runner: ExternalCommandRunner | undefined;

  /** Runner used for daemon/SSH execution (undefined => local) */
  get commandRunner(): ExternalCommandRunner | undefined {
    return this.runner;
  }

  constructor(options: PerfAnalyzerOptions = {}) {
    this.config = resolvePerfConfig(options.config);
    this.resolveTargetHint = options.resolveTargetHint;
    this.sessionId = options.sessionId;
    this.resolverOverride = options.resolver;
    this.runner = options.runner;
    const resolver =
      options.resolver ??
      new TargetResolver(
        this.config.jdkHome === undefined
          ? {}
          : { jdkHome: this.config.jdkHome },
      );
    this.probe = new PerfProber({
      resolver,
      ...(options.resolveTargetHint === undefined
        ? {}
        : { resolveTargetHint: options.resolveTargetHint }),
      ...(options.sessionId === undefined
        ? {}
        : { sessionId: options.sessionId }),
    });
    this.rebuildAtomics();
    this.compose = this.buildCompose();
  }

  private rebuildAtomics(): void {
    this.cpu = new CpuProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.heap = new HeapAnalyzer({ config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) });
    this.threads = new ThreadDumper({ config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) });
    this.gc = new GcMonitor({ config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) });
    this.jvm = new JvmProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.go = new GoProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.goTrace = new GoTraceProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.python = new PythonProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.rust = new RustProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.dotnet = new DotnetProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.ruby = new RubyProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.php = new PhpProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.node = new NodeProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.nodeDiagnostics = new NodeDiagnostics({ config: this.config });
    this.memory = new MemoryAnalyzer({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.native = new NativeProfiler({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.syscall = new SyscallTracer({
      config: this.config,
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    this.system = new SystemProbe({ config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) });
    this.report = new PerfReporter({ config: this.config });
  }

  private buildCompose(): PerfAnalyzer["compose"] {
    return {
      checkup: (target, options) =>
        performanceCheckup(target, options ?? {}, { config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }),
      cpuProfile: (target, options) =>
        cpuProfile(target, options ?? {}, {
          config: this.config,
          ...(this.runner === undefined ? {} : { runner: this.runner }),
        }),
      cpuDiff: (baseline, current, options) =>
        Promise.resolve(cpuDiff(baseline, current, options ?? {})),
      heapDiff: (target, options) =>
        heapDiffAnalysis(target, options ?? {}, { config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }),
      memoryProfile: (target, options) =>
        memoryProfile(target, options ?? {}, { config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }),
      gcAnalysis: (target, options) =>
        gcAnalysis(target, options ?? {}, { config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }),
      jfrAnalysis: (target, options) =>
        jfrAnalysis(target, options ?? {}, { config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }),
      traceAnalysis: (target, options) =>
        traceAnalysis(target, options ?? {}, { config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }),
      lock: (target, options) =>
        lockAnalysis(target, options ?? {}, { config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }),
      ioProfile: (target, options) =>
        ioProfile(target, options ?? {}, { config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }),
      hang: (target, options) =>
        hangAnalysis(target, options ?? {}, { config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }),
      baseline: (target, options) =>
        baselineCompare(target, options ?? {}, { config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }),
    };
  }

  /** Update configuration; rebuilds the internal resolver */
  configure(partial: Partial<PerfConfig>): this {
    this.config = mergePerfConfig(this.config, partial);
    if (this.resolverOverride === undefined) {
      const resolver = new TargetResolver(
        this.config.jdkHome === undefined
          ? {}
          : { jdkHome: this.config.jdkHome },
      );
      this.probe = new PerfProber({
        resolver,
        ...(this.resolveTargetHint === undefined
          ? {}
          : { resolveTargetHint: this.resolveTargetHint }),
        ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      });
    }
    this.rebuildAtomics();
    (this as { compose: PerfAnalyzer["compose"] }).compose = this.buildCompose();
    return this;
  }
}

/** Create a PerfAnalyzer */
export function createPerfAnalyzer(
  options: PerfAnalyzerOptions = {},
): PerfAnalyzer {
  return new PerfAnalyzer(options);
}
