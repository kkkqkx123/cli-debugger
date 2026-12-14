/**
 * SDK standalone performance client
 *
 * Programming facade over the perf domain. Accepts flexible target inputs,
 * selects local, daemon or SSH execution automatically and exposes compose
 * workflows, runs, gates, watch, push and exports in one place.
 */

import { PerfAnalyzer, createPerfAnalyzer } from "../../perf/index.js";
import { RunStore } from "../../perf/store/index.js";
import type { SaveRunInput, RunRecord } from "../../perf/store/index.js";
import {
  getPerfCapability,
  filterPerfCapabilities,
  suggestPerfCapabilities,
} from "../../perf/catalog/index.js";
import type { PerfCapability } from "../../perf/catalog/index.js";
import { runDoctor } from "../../perf/diagnostics/doctor.js";
import type { DoctorOptions, DoctorReport } from "../../perf/diagnostics/doctor.js";
import { runDiagnose } from "../../perf/diagnostics/diagnose.js";
import type { DiagnoseOptions, DiagnoseReport } from "../../perf/diagnostics/diagnose.js";
import { evaluateGate, parseThreshold } from "../../perf/gate/index.js";
import type { GateMetricName, GateResult } from "../../perf/gate/index.js";
import { computeUnifiedTrendStats } from "../../perf/gate/index.js";
import type { TrendMetricName, TrendStats } from "../../perf/gate/index.js";
import { runWatch } from "../../perf/observe/watch.js";
import type { PerfWatchOptions, PerfWatchResult, PerfWatchExecutor } from "../../perf/observe/watch.js";
import { pushFoldedStacks, pushPyroscope, pushPprofFile } from "../../perf/observe/continuous.js";
import type { PushFoldedOptions, PushPyroscopeOptions, PushResult } from "../../perf/observe/continuous.js";
import { createBundle } from "../../perf/output/bundle.js";
import type { BundleOptions, BundleResult } from "../../perf/output/bundle.js";
import { renderHtmlReport } from "../../perf/output/html.js";
import type { HtmlReportOptions } from "../../perf/output/html.js";
import { renderResultMarkdown, renderCapabilityListMarkdown } from "../../perf/output/markdown/index.js";
import { TargetResolver } from "../../perf/target/index.js";
import { DaemonCommandRunner } from "../../perf/runners/daemon-runner.js";
import type { PerfIpcClient } from "../../perf/runners/daemon-runner.js";
import { SshCommandRunner, parseSshEndpoint } from "../../perf/runners/ssh-runner.js";
import type { ExternalCommandRunner } from "../../perf/runners/runner.js";
import { PerfError, PerfErrorCode } from "../../perf/errors.js";
import {
  dispatchPerfCapability,
  capabilityNeedsTarget,
  capabilitySupportsRemote,
  unsupportedRemoteError,
} from "../../perf/dispatch.js";
import type { DispatchOptions, RemoteRunnerKind } from "../../perf/dispatch.js";
import type { PerfConfig } from "../../types/config.js";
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
  PerfTargetHint,
  TraceAnalysisResult,
} from "../../perf/types/index.js";
import type { BaselineComposeOptions } from "../../perf/compose/baseline.js";
import type { CheckupOptions } from "../../perf/compose/checkup/index.js";
import type { CpuDiffOptions } from "../../perf/compose/cpu-diff.js";
import type { CpuProfileComposeOptions } from "../../perf/compose/cpu-profile.js";
import type { GcAnalysisComposeOptions } from "../../perf/compose/gc-analysis.js";
import type { HangAnalysisComposeOptions } from "../../perf/compose/hang.js";
import type { HeapDiffOptions } from "../../perf/compose/heap-diff.js";
import type { IoProfileComposeOptions } from "../../perf/compose/io.js";
import type { JfrAnalysisComposeOptions } from "../../perf/compose/jfr-analysis.js";
import type { LockAnalysisComposeOptions } from "../../perf/compose/lock.js";
import type { MemoryProfileComposeOptions } from "../../perf/compose/memory-profile.js";
import type { TraceAnalysisComposeOptions } from "../../perf/compose/trace-analysis.js";
import { resolvePerfTarget, runnerForTarget } from "./target.js";
import type { PerfTargetInput } from "./target.js";
import { PerfEventEmitter } from "./events.js";
import type { PerfEventMap } from "./events.js";
import { createPerfQuery } from "./query.js";
import type { PerfQueryModule } from "./query.js";
import { createPerfFormat } from "./format.js";
import type { PerfFormatModule } from "./format.js";
import { createPerfAssert } from "./assert.js";
import type { PerfAssertModule } from "./assert.js";

/** Options for creating a PerfClient */
export interface PerfClientOptions {
  config?: Partial<PerfConfig>;
  resolver?: TargetResolver;
  runner?: ExternalCommandRunner;
  daemonClient?: PerfIpcClient;
  sessionId?: string;
  resolveTargetHint?: () => Promise<PerfTargetHint | null>;
}

/** Input for saving a run with a flexible target */
export interface SavePerfRunInput extends Omit<SaveRunInput, "target"> {
  target: PerfTargetInput;
}

/** Threshold input for gate checks */
export type PerfGateThresholds = Partial<Record<GateMetricName, string>>;

/**
 * Canonical perf capability names, mirroring `PERF_CAPABILITIES` in
 * `src/perf/catalog/entries.ts`. Extend this union when a capability is
 * added to the catalog; unknown names stay valid at runtime via the
 * `(string & {})` escape hatch in `PerfClient.run`, they only lose
 * editor autocomplete.
 */
export type PerfCapabilityName =
  // CPU
  | "cpu.profile"
  | "cpu.stat"
  | "cpu.offcpu"
  | "cpu.c2c"
  | "cpu.async"
  // Memory
  | "mem.heap"
  | "mem.histo"
  | "mem.dump"
  | "mem.diff"
  | "mem.profile"
  // Threads / GC / traces / IO / system
  | "thread.dump"
  | "thread.hang"
  | "thread.lock"
  | "gc.sample"
  | "gc.jfr"
  | "trace.run"
  | "io.profile"
  | "syscall.summary"
  | "system.snapshot"
  // JVM diagnostics
  | "vm.jinfo"
  | "vm.nmt"
  | "vm.jattach"
  // Compose workflows
  | "doctor"
  | "checkup"
  | "baseline"
  | "diagnose"
  // Go
  | "go.cpu"
  | "go.heap"
  | "go.goroutine"
  | "go.block"
  | "go.mutex"
  | "go.trace"
  | "go.bench"
  // Python
  | "python.dump"
  | "python.record"
  | "python.instrument"
  | "python.scalene"
  | "python.line"
  // Node.js
  | "node.cpu"
  | "node.heap"
  | "node.gc"
  | "node.report"
  | "node.loop"
  | "node.snapshot"
  // Rust
  | "rust.cpu"
  | "rust.heap"
  | "rust.flame"
  | "rust.bench"
  // .NET
  | "dotnet.cpu"
  | "dotnet.heap"
  | "dotnet.gc"
  | "dotnet.threads"
  | "dotnet.counters"
  | "dotnet.dump"
  // Ruby
  | "ruby.cpu"
  | "ruby.dump"
  | "ruby.memory"
  | "ruby.instrument"
  // PHP
  | "php.cpu"
  | "php.dump"
  | "php.memory"
  | "php.xdebug"
  // Native
  | "native.cachegrind"
  | "native.helgrind"
  | "native.symbols"
  | "native.gdbstack"
  // Output tooling
  | "flame.render"
  | "speedscope.convert"
  | "push.continuous";

/** Standalone performance client */
export class PerfClient {
  readonly events = new PerfEventEmitter();
  private analyzerInstance: PerfAnalyzer;
  private storeInstance: RunStore;
  private resolverInstance: TargetResolver;
  private runnerInstance: ExternalCommandRunner | undefined;
  private daemonClient: PerfIpcClient | undefined;
  private readonly sessionId: string | undefined;
  private readonly resolveTargetHint: (() => Promise<PerfTargetHint | null>) | undefined;
  private queryInstance: PerfQueryModule | null = null;
  private formatInstance: PerfFormatModule | null = null;
  private assertInstance: PerfAssertModule | null = null;

  constructor(options: PerfClientOptions = {}) {
    this.resolverInstance = options.resolver ?? new TargetResolver();
    this.daemonClient = options.daemonClient;
    this.sessionId = options.sessionId;
    this.resolveTargetHint = options.resolveTargetHint;
    this.runnerInstance =
      options.runner ?? (options.daemonClient === undefined ? undefined : new DaemonCommandRunner(options.daemonClient));
    this.analyzerInstance = createPerfAnalyzer({
      ...(options.config === undefined ? {} : { config: options.config }),
      resolver: this.resolverInstance,
      ...(this.runnerInstance === undefined ? {} : { runner: this.runnerInstance }),
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      ...(this.resolveTargetHint === undefined ? {} : { resolveTargetHint: this.resolveTargetHint }),
    });
    this.storeInstance = new RunStore({ rootDir: this.analyzerInstance.config.storageDir });
  }

  /** Current perf configuration */
  get config(): PerfConfig {
    return this.analyzerInstance.config;
  }

  /** Underlying analyzer for atomic profilers and raw compose access */
  get analyzer(): PerfAnalyzer {
    return this.analyzerInstance;
  }

  /** Run store for persisted reports */
  get store(): RunStore {
    return this.storeInstance;
  }

  /** Query helpers over collected profiles */
  get query(): PerfQueryModule {
    if (this.queryInstance === null) {
      this.queryInstance = createPerfQuery();
    }
    return this.queryInstance;
  }

  /** String rendering for perf results */
  get format(): PerfFormatModule {
    if (this.formatInstance === null) {
      this.formatInstance = createPerfFormat();
    }
    return this.formatInstance;
  }

  /** Timeout-based perf assertions bound to this client */
  get assert(): PerfAssertModule {
    if (this.assertInstance === null) {
      this.assertInstance = createPerfAssert(this);
    }
    return this.assertInstance;
  }

  /** Subscribe to a perf event (forwards to {@link events}) */
  on<K extends keyof PerfEventMap>(event: K, handler: PerfEventMap[K]): this;
  on(event: string | symbol, handler: (...args: unknown[]) => void): this;
  on(event: string | symbol, handler: (...args: unknown[]) => void): this {
    this.events.on(event, handler);
    return this;
  }

  /** Unsubscribe from a perf event (forwards to {@link events}) */
  off<K extends keyof PerfEventMap>(event: K, handler: PerfEventMap[K]): this;
  off(event: string | symbol, handler: (...args: unknown[]) => void): this;
  off(event: string | symbol, handler: (...args: unknown[]) => void): this {
    this.events.off(event, handler);
    return this;
  }

  /** Subscribe once to a perf event (forwards to {@link events}) */
  once<K extends keyof PerfEventMap>(event: K, handler: PerfEventMap[K]): this;
  once(event: string | symbol, handler: (...args: unknown[]) => void): this;
  once(event: string | symbol, handler: (...args: unknown[]) => void): this {
    this.events.once(event, handler);
    return this;
  }

  /**
   * Run a profiling workflow with timing and event wiring.
   * Emits a `profile` event with the result and duration on success, and an
   * `error` event before rethrowing on failure.
   */
  private async runProfile<T>(
    capability: string,
    target: PerfTarget,
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      const result = await fn();
      this.events.emitProfile(capability, target, {
        result,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      this.events.emitError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Update configuration and rebuild dependent state */
  configure(partial: Partial<PerfConfig>): this {
    const before = this.analyzerInstance.config.storageDir;
    this.analyzerInstance.configure(partial);
    if (this.analyzerInstance.config.storageDir !== before) {
      this.storeInstance = new RunStore({ rootDir: this.analyzerInstance.config.storageDir });
    }
    return this;
  }

  /** Replace the command runner and rebuild the analyzer */
  setRunner(runner: ExternalCommandRunner | undefined): this {
    this.runnerInstance = runner;
    this.analyzerInstance = createPerfAnalyzer({
      config: this.analyzerInstance.config,
      resolver: this.resolverInstance,
      ...(runner === undefined ? {} : { runner }),
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      ...(this.resolveTargetHint === undefined ? {} : { resolveTargetHint: this.resolveTargetHint }),
    });
    return this;
  }

  /** Execute tools through a daemon client */
  useDaemon(client: PerfIpcClient): this {
    this.daemonClient = client;
    return this.setRunner(new DaemonCommandRunner(client));
  }

  /** Execute tools through an SSH endpoint */
  useSsh(endpoint: string): this {
    return this.setRunner(new SshCommandRunner(parseSshEndpoint(endpoint)));
  }

  /** Resolve any target input, falling back to the debug session hint */
  async resolve(input?: PerfTargetInput): Promise<PerfTarget> {
    if (input === undefined) {
      if (this.resolveTargetHint === undefined) {
        throw new PerfError(
          PerfErrorCode.InvalidTarget,
          "No performance target was specified",
          ["Pass a PID, process name or endpoint explicitly."],
        );
      }
      const hint = await this.resolveTargetHint();
      const target = await this.resolverInstance.resolveFromHint(hint, {
        ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      });
      await this.resolverInstance.validate(target);
      return target;
    }
    const target = await resolvePerfTarget(input, {
      resolver: this.resolverInstance,
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
    });
    const autoRunner = runnerForTarget(target, this.daemonClient);
    if (autoRunner !== undefined && this.runnerInstance === undefined) {
      this.setRunner(autoRunner);
    }
    await this.resolverInstance.validate(target);
    return target;
  }

  /**
   * Execute one canonical capability by name, mirroring `dap perf run`.
   * Resolves the target when the capability needs one, then dispatches through
   * the shared perf dispatcher. Events flow through runProfile.
   *
   * `capabilityName` accepts any string; known names (see
   * {@link PerfCapabilityName}) get editor autocomplete. Because capability
   * result types are heterogeneous, prefer the typed compose methods
   * (`checkup`, `cpuProfile`, ...) when a fixed result type matters.
   */
  async run(
    capabilityName: PerfCapabilityName | (string & {}),
    target?: PerfTargetInput,
    options: DispatchOptions = {},
  ): Promise<unknown> {
    const capability = getPerfCapability(capabilityName);
    if (capability === undefined) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Unknown capability '${capabilityName}'`,
        [
          ...this.suggest(capabilityName).map((name) => `Did you mean '${name}'?`),
          "List capabilities with perf.capabilities().",
        ],
      );
    }
    const needsTarget = capabilityNeedsTarget(capabilityName);
    let resolved: PerfTarget | undefined;
    if (needsTarget) {
      resolved = await this.resolve(target);
    } else if (target !== undefined) {
      resolved = await this.resolve(target);
    }
    const remoteKind: RemoteRunnerKind | undefined =
      this.runnerInstance instanceof SshCommandRunner
        ? "ssh"
        : this.runnerInstance instanceof DaemonCommandRunner
          ? "daemon"
          : undefined;
    if (remoteKind !== undefined && needsTarget && !capabilitySupportsRemote(capabilityName, remoteKind)) {
      throw unsupportedRemoteError(capabilityName, remoteKind);
    }
    const exec = (): Promise<unknown> =>
      dispatchPerfCapability(this.analyzerInstance, capabilityName, resolved, options);
    if (resolved === undefined) {
      return exec();
    }
    return this.runProfile(capabilityName, resolved, exec);
  }

  /** List catalog capabilities with optional group or runtime filtering */
  capabilities(filter: { group?: string; runtime?: PerfTarget["runtime"]; preferredOnly?: boolean } = {}): PerfCapability[] {
    return filterPerfCapabilities(filter);
  }

  /** Look up one capability by canonical name */
  capability(name: string): PerfCapability | undefined {
    return getPerfCapability(name);
  }

  /** Suggest capability names close to an unknown input */
  suggest(name: string, limit = 3): string[] {
    return suggestPerfCapabilities(name, limit);
  }

  /** Render the capability catalog as Markdown */
  capabilitiesMarkdown(): string {
    return renderCapabilityListMarkdown(this.capabilities());
  }

  /** Run zero-sampling preflight checks */
  async runDoctor(options: { target?: PerfTargetInput; platform?: string } = {}): Promise<DoctorReport> {
    const target = options.target === undefined ? undefined : await this.resolve(options.target);
    return runDoctor({
      ...(target === undefined ? {} : { target }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      config: this.config,
    } satisfies DoctorOptions);
  }

  /** Run scenario triage for a target */
  async diagnose(target: PerfTargetInput, options: DiagnoseOptions = {}): Promise<DiagnoseReport> {
    const resolved = await this.resolve(target);
    return runDiagnose(resolved, { ...options, config: options.config ?? this.config });
  }

  /** Full checkup with findings */
  async checkup(target: PerfTargetInput, options: CheckupOptions = {}): Promise<CheckupReport> {
    const resolved = await this.resolve(target);
    return this.runProfile("checkup", resolved, () =>
      this.analyzerInstance.compose.checkup(resolved, options),
    );
  }

  /** Cross-runtime CPU profile */
  async cpuProfile(target: PerfTargetInput, options: CpuProfileComposeOptions = {}): Promise<CpuProfileResult> {
    const resolved = await this.resolve(target);
    return this.runProfile("cpu.profile", resolved, () =>
      this.analyzerInstance.compose.cpuProfile(resolved, options),
    );
  }

  /** CPU diff between two collected profiles */
  async cpuDiff(baseline: CpuProfile, current: CpuProfile, options: CpuDiffOptions = {}): Promise<CpuDiffResult> {
    return this.analyzerInstance.compose.cpuDiff(baseline, current, options);
  }

  /** Heap growth between two samples */
  async heapDiff(target: PerfTargetInput, options: HeapDiffOptions = {}): Promise<HeapDiffResult> {
    const resolved = await this.resolve(target);
    return this.runProfile("mem.diff", resolved, () =>
      this.analyzerInstance.compose.heapDiff(resolved, options),
    );
  }

  /** Cross-language memory profile */
  async memoryProfile(target: PerfTargetInput, options: MemoryProfileComposeOptions = {}): Promise<MemoryProfileResult> {
    const resolved = await this.resolve(target);
    return this.runProfile("mem.profile", resolved, () =>
      this.analyzerInstance.compose.memoryProfile(resolved, options),
    );
  }

  /** GC analysis */
  async gcAnalysis(target: PerfTargetInput, options: GcAnalysisComposeOptions = {}): Promise<GcAnalysisResult> {
    const resolved = await this.resolve(target);
    return this.runProfile("gc.sample", resolved, () =>
      this.analyzerInstance.compose.gcAnalysis(resolved, options),
    );
  }

  /** JFR analysis */
  async jfrAnalysis(target: PerfTargetInput, options: JfrAnalysisComposeOptions = {}): Promise<JfrAnalysisResult> {
    const resolved = await this.resolve(target);
    return this.runProfile("gc.jfr", resolved, () =>
      this.analyzerInstance.compose.jfrAnalysis(resolved, options),
    );
  }

  /** Execution trace analysis */
  async traceAnalysis(target: PerfTargetInput, options: TraceAnalysisComposeOptions = {}): Promise<TraceAnalysisResult> {
    const resolved = await this.resolve(target);
    return this.runProfile("trace.run", resolved, () =>
      this.analyzerInstance.compose.traceAnalysis(resolved, options),
    );
  }

  /** Lock contention analysis */
  async lockAnalysis(target: PerfTargetInput, options: LockAnalysisComposeOptions = {}): Promise<LockAnalysisResult> {
    const resolved = await this.resolve(target);
    return this.runProfile("thread.lock", resolved, () =>
      this.analyzerInstance.compose.lock(resolved, options),
    );
  }

  /** IO profile */
  async ioProfile(target: PerfTargetInput, options: IoProfileComposeOptions = {}): Promise<IoProfileResult> {
    const resolved = await this.resolve(target);
    return this.runProfile("io.profile", resolved, () =>
      this.analyzerInstance.compose.ioProfile(resolved, options),
    );
  }

  /** Hang triage */
  async hangAnalysis(target: PerfTargetInput, options: HangAnalysisComposeOptions = {}): Promise<HangAnalysisResult> {
    const resolved = await this.resolve(target);
    return this.runProfile("thread.hang", resolved, () =>
      this.analyzerInstance.compose.hang(resolved, options),
    );
  }

  /** Baseline capture or diff */
  async baseline(target: PerfTargetInput, options: BaselineComposeOptions = {}): Promise<BaselineResult> {
    const resolved = await this.resolve(target);
    return this.runProfile("baseline", resolved, () =>
      this.analyzerInstance.compose.baseline(resolved, options),
    );
  }

  /** Continuous sampling with alert evaluation */
  async watch(target: PerfTargetInput, options: PerfWatchOptions = {}): Promise<PerfWatchResult> {
    const resolved = await this.resolve(target);
    if (this.runnerInstance instanceof SshCommandRunner) {
      throw new PerfError(
        PerfErrorCode.UnsupportedPlatform,
        "Continuous watch is not supported over an SSH runner",
        [
          "Run `perf watch` on the target host, or attach a daemon that owns the target.",
          "Endpoint-based sampling (cpu.profile/cpu.stat) remains available over SSH for supported targets.",
        ],
      );
    }
    const executor = this.runnerInstance as PerfWatchExecutor | undefined;
    const useExecutor =
      executor !== undefined && typeof executor.watch === "function" ? executor : undefined;
    const result = await runWatch(resolved, {
      ...options,
      config: options.config ?? this.config,
      ...(this.runnerInstance === undefined ? {} : { runner: this.runnerInstance }),
      ...(useExecutor === undefined ? {} : { executor: useExecutor }),
      onPoint: (point) => {
        this.events.emitPoint(point);
        options.onPoint?.(point);
      },
    });
    for (const alert of result.alerts) {
      this.events.emitAlert(alert.expression, alert.value, alert.at);
    }
    return result;
  }

  /** Push folded stacks to a Pyroscope-compatible collector */
  async pushFoldedStacks(stacks: string[] | string, options: PushFoldedOptions): Promise<PushResult> {
    return pushFoldedStacks(stacks, options);
  }

  /** Push folded stacks or a pprof file to Pyroscope or Alloy */
  async pushPyroscope(
    profile: string[] | string | { pprofFile: string },
    options: PushPyroscopeOptions,
  ): Promise<PushResult> {
    return pushPyroscope(profile, options);
  }

  /** Push a raw pprof file to a Pyroscope or Alloy ingest endpoint */
  async pushPprofFile(profileFile: string, options: PushPyroscopeOptions): Promise<PushResult> {
    return pushPprofFile(profileFile, options);
  }

  /** Save a report to the run store */
  async saveRun(input: SavePerfRunInput): Promise<RunRecord> {
    const target = await this.resolve(input.target);
    return this.storeInstance.save({ ...input, target });
  }

  /** List stored runs, newest first */
  async listRuns(filter: { pid?: number; last?: number } = {}): Promise<RunRecord[]> {
    return this.storeInstance.list(filter);
  }

  /** Load a stored run with its report */
  async showRun(id: string): Promise<{ record: RunRecord; report: unknown }> {
    return this.storeInstance.show(id);
  }

  /** Remove a stored run */
  async removeRun(id: string): Promise<boolean> {
    return this.storeInstance.remove(id);
  }

  /** Trend statistics for one metric across stored runs */
  async trend(metric: TrendMetricName, runIds: string[]): Promise<TrendStats> {
    const snapshots = await Promise.all(runIds.map((id) => this.storeInstance.metricsFor(id)));
    return computeUnifiedTrendStats(snapshots.map((snapshot) => snapshot[metric]));
  }

  /** Evaluate a regression gate between two reports */
  gate(
    baseline: unknown,
    current: unknown,
    thresholds: PerfGateThresholds,
    ids: { baselineRunId?: string; currentRunId?: string } = {},
  ): GateResult {
    const parsed = Object.entries(thresholds).map(([metric, expression]) =>
      parseThreshold(metric as GateMetricName, expression as string),
    );
    return evaluateGate(baseline, current, parsed, {
      baselineRunId: ids.baselineRunId ?? "baseline",
      currentRunId: ids.currentRunId ?? "current",
    });
  }

  /**
   * Render any perf result as Markdown.
   * @deprecated Use `format.markdown` via {@link PerfClient.format}. Removed in the next major version.
   */
  renderMarkdown(kind: string, value: unknown, top?: number): string {
    return renderResultMarkdown(kind, value, top === undefined ? {} : { top });
  }

  /** Render a perf report as a self-contained HTML document */
  renderHtml(report: unknown, options: HtmlReportOptions = {}): string {
    return renderHtmlReport(report, options);
  }

  /** Save a report through the analyzer reporter */
  async exportReport(
    report: object,
    options: { name: string; format: "json" | "markdown"; redact?: boolean },
  ): Promise<{ file: string; bytes: number }> {
    return this.analyzerInstance.report.save(report, options);
  }

  /** Create an incident bundle for a stored run */
  async bundle(runId: string, options: BundleOptions): Promise<BundleResult> {
    return createBundle(this.storeInstance, runId, options);
  }
}

/** Create a standalone perf client */
export function createPerfClient(options: PerfClientOptions = {}): PerfClient {
  return new PerfClient(options);
}
