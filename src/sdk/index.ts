/**
 * cli-debugger — Public API Entry Point
 *
 * The SDK provides a programmatic debugging API with:
 * - Debugger main class (chainable, event-driven)
 * - Query module (rich data inspection)
 * - Config builder (fluent configuration)
 * - Presets (pre-built configurations)
 * - Event system (subscription-based event handling)
 *
 * @example
 * ```ts
 * import { Debugger, Presets } from 'cli-debugger';
 *
 * const dbg = await Debugger.connect(Presets.jdwp(5005));
 * await dbg.breakpoint('com.example.App:42');
 * await dbg.continue();
 *
 * dbg.on('breakpoint', (event) => {
 *   console.log('Breakpoint hit at', event.location);
 * });
 * ```
 */

// ─── Main Class ───

export { Debugger } from "./debugger.js";
export type {
  WatchOptions,
  WatchHandle,
  BreakpointOptions,
  InspectOptions,
  DaemonConnectOptions,
  DisconnectOptions,
  ContinueToOptions,
  SavedBreakpoint,
  BreakpointHitStat,
  SdkSessionInfo,
  DataBreakpointOptions,
  SymbolQueryOptions,
  TypeInfoOptions,
  LocalsOptions,
} from "./debugger.js";

// ─── Multi-target orchestration ───

export { DebuggerGroup } from "./group.js";
export type { NamedDebugger } from "./group.js";

// ─── Logpoints ───

export { formatLogpointMessage, extractTemplateTokens } from "./logpoint.js";
export type { LogpointOptions, LogpointHandle } from "./logpoint.js";

// ─── Launch / Attach ───

export { resolveLaunchProtocol } from "./launch.js";
export type { LaunchOptions, AttachOptions } from "./launch.js";

// ─── Output ───

export { OutputCollector } from "./output.js";
export type { OutputLine, OutputQueryOptions, OutputStream, OutputSource } from "./output.js";

// ─── Events ───

export { DebuggerEventEmitter } from "./events.js";
export type {
  BreakpointEvent,
  OutputEvent,
  ThreadEvent,
  StateEvent,
  ErrorEvent,
  StopEventType,
  StopEvent,
  TerminatedEvent,
  SdkEventMap,
  WaitForStopOptions,
} from "./events.js";

// ─── Config ───

export { ConfigBuilder, Presets, detectProtocol, resolveDebugConfig } from "./config/index.js";
export type { DebugConfig } from "../types/config.js";
export type { VersionInfo, Capabilities } from "../types/metadata.js";

// ─── Query ───

export { createQuery } from "./query/index.js";
export type {
  QueryModule,
  QueryOptions,
  SourceContextOptions,
  VariableDetail,
  SourceContext,
  StackFilter,
  BreakpointFilter,
} from "./query/index.js";

// ─── Assert ───

export { createAssert, AssertionError } from "./assert/index.js";
export type { AssertModule, AssertOptions, EvalAssertOptions, TopFrameOptions } from "./assert/index.js";

// ─── Format ───

export { createFormat } from "./format/index.js";
export type { FormatModule, FormatOptions } from "./format/index.js";

// ─── Perf ───

export { PerfClient, createPerfClient, PerfConfigBuilder, PerfEventEmitter } from "./perf/index.js";
export { createPerfQuery, createPerfFormat, createPerfAssert, PerfAssertionError } from "./perf/index.js";
export { resolvePerfTarget, runnerForTarget, isPerfTarget } from "./perf/index.js";
export type {
  PerfClientOptions,
  SavePerfRunInput,
  PerfGateThresholds,
  DispatchOptions,
  PerfTargetInput,
  PidTargetInput,
  PortTargetInput,
  NameTargetInput,
  EndpointTargetInput,
  JmxTargetInput,
  PerfPresetName,
  PerfProfileEvent,
  PerfAlertEvent,
  PerfPointEvent,
  PerfErrorEvent,
  PerfEventMap,
  PerfQueryModule,
  PerfFormatModule,
  PerfAssertModule,
} from "./perf/index.js";

// ─── Re-exported Core Types ───

export type {
  ThreadInfo,
  StackFrame,
  BreakpointInfo,
  Variable,
  DebugEvent,
} from "../types/debug.js";

export type { EvalOptions, EvalResult, ExpandedVariable } from "../protocol/extended.js";

export type { AutoContext } from "../session/manager.js";