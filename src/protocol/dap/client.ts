/**
 * DAP (Debug Adapter Protocol) Client facade.
 *
 * Implements the DebugProtocol interface using DAP messages and delegates the
 * concrete behaviour to focused modules (session/events/breakpoints/execution/
 * inspection/evaluation/metadata/extensions/helpers). This is the base class
 * that py-debug extends with language-specific configuration.
 */

import type { DebugProtocol } from "../base.js";
import type { ExtendedDebugProtocol } from "../extended.js";
import type { DebugConfig } from "../../types/config.js";
import { DebugConfigSchema } from "../../types/config.js";
import type { VersionInfo, Capabilities } from "../../types/metadata.js";
import type {
  ThreadInfo,
  StackFrame,
  BreakpointInfo,
  Variable,
  DebugEvent,
} from "../../types/debug.js";
import type {
  EvalOptions,
  EvalResult,
  ExtendedBreakpointInfo,
  TargetMetadata,
  ExpandedVariable,
  TypeInfo,
  ThreadBatchInfo,
  SymbolInfo,
} from "../extended.js";
import type { DAPTransport, DAPEvent } from "./transport.js";
import type { HostedAdapterHandle } from "./hosting.js";
import { EventChannel } from "../events.js";
import { commandError, ErrorCodes } from "../errors.js";
import type { PerfTargetHint } from "../../types/perf.js";

import * as dapSession from "./session.js";
import * as dapEvents from "./events.js";
import * as dapBreakpoints from "./breakpoints.js";
import * as dapExecution from "./execution.js";
import * as dapInspection from "./inspection.js";
import * as dapEvaluation from "./evaluation.js";
import * as dapMetadata from "./metadata.js";
import * as dapExtensions from "./extensions.js";
import * as dapHelpers from "./helpers.js";

/**
 * DAP-specific configuration (beyond base DebugConfig)
 */
export interface DAPAdapterConfig {
  /** Adapter name (e.g., "py-debug", "js-debug") */
  name: string;
  /** Supported languages */
  languages: string[];
  /** Runtime name for metadata */
  runtimeName: string;
  /** Launch configuration for the adapter */
  launchConfig: Record<string, unknown>;
  /** Protocol version string */
  protocolVersion: string;
}

/**
 * Base DAP client implementing the DebugProtocol interface.
 *
 * Shared state is public so the feature modules can operate on it; subclasses
 * keep the same accessibility for these members as before.
 */
export abstract class BaseDAPClient implements DebugProtocol, ExtendedDebugProtocol {
  config: DebugConfig;
  adapterConfig: DAPAdapterConfig;
  transport: DAPTransport | null = null;
  connected = false;
  /** Hosted adapter process when adapterHosting is configured */
  hostedAdapter: HostedAdapterHandle | null = null;
  adapterID: string | null = null;
  breakpointMap = new Map<string, { id: string; dapId: number; location: string; enabled: boolean; hitCount: number; condition?: string; hitCondition?: string }>();
  /** Maps source path to set of breakpoint IDs for that source (per-source replacement) */
  breakpointSourceMap = new Map<string, Set<string>>();
  nextBreakpointId = 1;
  exceptionBreakpointMap = new Map<string, { bpId: string; dapFilter: string }>();
  /** Exception breakpoint filters advertised by the adapter (initialize response) */
  exceptionBreakpointFilters: Array<{ filter: string; label?: string; default?: boolean }> = [];
  /** Shared event pump: bounded queue, waiter wakeup, push consumer */
  events = new EventChannel();
  /** PID reported by the DAP process event */
  targetProcessId: number | undefined;
  /** Process name reported by the DAP process event */
  targetProcessName: string | undefined;
  adapterCapabilities: Record<string, boolean> = {};

  constructor(config: DebugConfig, adapterConfig: DAPAdapterConfig) {
    this.config = DebugConfigSchema.parse(config);
    this.adapterConfig = adapterConfig;
  }

  /**
   * Format a breakpoint hit count into this adapter's hitCondition syntax.
   * Adapters differ: the VS Code default (`=N`) is not understood by every
   * adapter, so subclasses may override (e.g. debugpy expects a plain integer).
   */
  formatHitCondition(hitCount: number): string {
    return `=${Math.floor(hitCount)}`;
  }

  // ==================== Lifecycle ====================

  async connect(): Promise<void> {
    return dapSession.connect(this);
  }

  async close(): Promise<void> {
    return dapSession.close(this);
  }

  isConnected(): boolean {
    return dapSession.isConnected(this);
  }

  // ==================== Metadata ====================

  protocolName(): string {
    return dapMetadata.protocolName(this);
  }

  supportedLanguages(): string[] {
    return dapMetadata.supportedLanguages(this);
  }

  async version(): Promise<VersionInfo> {
    return dapMetadata.version(this);
  }

  async capabilities(): Promise<Capabilities> {
    return dapMetadata.capabilities(this);
  }

  async getTargetMetadata(): Promise<TargetMetadata> {
    return dapMetadata.getTargetMetadata(this);
  }

  // ==================== Thread Management ====================

  async threads(): Promise<ThreadInfo[]> {
    return dapExecution.threads(this);
  }

  async stack(threadId: string): Promise<StackFrame[]> {
    return dapExecution.stack(this, threadId);
  }

  async threadState(threadId: string): Promise<string> {
    return dapExecution.threadState(this, threadId);
  }

  // ==================== Execution Control ====================

  async suspend(threadId?: string): Promise<void> {
    return dapExecution.suspend(this, threadId);
  }

  async resume(threadId?: string): Promise<void> {
    return dapExecution.resume(this, threadId);
  }

  async stepInto(threadId: string): Promise<void> {
    return dapExecution.stepInto(this, threadId);
  }

  async stepOver(threadId: string): Promise<void> {
    return dapExecution.stepOver(this, threadId);
  }

  async stepOut(threadId: string): Promise<void> {
    return dapExecution.stepOut(this, threadId);
  }

  async reverseContinue(threadId: string): Promise<void> {
    this.requireReverseCapability();
    return dapExecution.reverseContinue(this, threadId);
  }

  async stepBack(threadId: string): Promise<void> {
    this.requireReverseCapability();
    return dapExecution.stepBack(this, threadId);
  }

  private requireReverseCapability(): void {
    if (this.adapterCapabilities["supportsStepBack"] !== true) {
      throw commandError(
        ErrorCodes.UnsupportedCommand,
        "Reverse debugging is not supported by this adapter",
      );
    }
  }

  // ==================== Breakpoint Management ====================

  async setBreakpoint(
    location: string,
    condition?: string,
    type?: "line" | "method-entry" | "method-exit" | "exception" | "field-access" | "field-modify" | "class-load" | "class-unload" | "thread-start" | "thread-death",
    hitCount?: number,
  ): Promise<string> {
    return dapBreakpoints.setBreakpoint(this, location, condition, type, hitCount);
  }

  async removeBreakpoint(id: string): Promise<void> {
    return dapBreakpoints.removeBreakpoint(this, id);
  }

  async clearBreakpoints(): Promise<void> {
    return dapBreakpoints.clearBreakpoints(this);
  }

  async enableBreakpoint(id: string): Promise<void> {
    return dapBreakpoints.enableBreakpoint(this, id);
  }

  async disableBreakpoint(id: string): Promise<void> {
    return dapBreakpoints.disableBreakpoint(this, id);
  }

  async breakpoints(): Promise<BreakpointInfo[]> {
    return dapBreakpoints.breakpoints(this);
  }

  async getBreakpointInfo(id: string): Promise<ExtendedBreakpointInfo> {
    return dapBreakpoints.getBreakpointInfo(this, id);
  }

  // ==================== Variable Inspection ====================

  async locals(threadId: string, frameIndex: number): Promise<Variable[]> {
    return dapInspection.locals(this, threadId, frameIndex);
  }

  async fields(objectId: string): Promise<Variable[]> {
    return dapInspection.fields(this, objectId);
  }

  async setField(objectId: string, fieldId: string, value: unknown): Promise<void> {
    return dapInspection.setField(this, objectId, fieldId, value);
  }

  /** Recursively expand variable fields using the DAP VariablesReference chain. */
  async expandVariable(
    objectId: string,
    depth: number = 1,
    maxChildren: number = 50,
  ): Promise<ExpandedVariable[]> {
    return dapInspection.expandVariable(this, objectId, depth, maxChildren);
  }

  // ==================== Expression Evaluation ====================

  async eval(
    expression: string,
    threadId: string,
    frameIndex: number,
    options?: EvalOptions,
  ): Promise<EvalResult> {
    return dapEvaluation.evalExpression(this, expression, threadId, frameIndex, options);
  }

  // ==================== Extended Metadata ====================

  async getThreadBatchInfo(threadId: string, maxLevels: number = 200): Promise<ThreadBatchInfo> {
    return dapMetadata.getThreadBatchInfo(this, threadId, maxLevels);
  }

  async getSymbol(
    threadId: string,
    frameIndex: number,
    symbolName?: string,
    fuzzyMatch?: boolean,
  ): Promise<SymbolInfo> {
    return dapMetadata.getSymbol(this, threadId, frameIndex, symbolName, fuzzyMatch);
  }

  async getTypeInfo(
    typeName: string,
    includeFields?: boolean,
    includeTemplateArgs?: boolean,
  ): Promise<TypeInfo> {
    return dapMetadata.getTypeInfo(this, typeName, includeFields, includeTemplateArgs);
  }

  supportsFeature(feature: string): boolean {
    return dapMetadata.supportsFeature(this, feature);
  }

  // ==================== P2: Advanced Debug Queries ====================

  async exceptionInfo(threadId: string): Promise<{
    id: number;
    description: string;
    breakMode: string;
    details?: {
      message?: string;
      typeName?: string;
      stackTrace?: string;
    };
  }> {
    return dapExtensions.exceptionInfo(this, threadId);
  }

  async loadedSources(): Promise<string[]> {
    return dapExtensions.loadedSources(this);
  }

  async breakpointLocations(sourcePath: string, line?: number): Promise<number[]> {
    return dapExtensions.breakpointLocations(this, sourcePath, line);
  }

  // ==================== P3: Lifecycle Extensions ====================

  async terminate(restart?: boolean): Promise<void> {
    return dapExtensions.terminate(this, restart);
  }

  async modules(): Promise<Array<{
    id: number | string;
    name: string;
    path?: string;
    version?: string;
    isOptimized?: boolean;
  }>> {
    return dapExtensions.modules(this);
  }

  // ==================== Event Handling ====================

  async waitForEvent(timeout?: number): Promise<DebugEvent | null> {
    return dapEvents.waitForEvent(this, timeout);
  }

  drainEvents(): DebugEvent[] {
    return dapEvents.drainEvents(this);
  }

  setEventHandler(handler: ((event: DebugEvent) => void) | null): void {
    dapEvents.setEventHandler(this, handler);
  }

  async waitForStopEvent(timeout?: number): Promise<DebugEvent | null> {
    return dapEvents.waitForStopEvent(this, timeout);
  }

  // ==================== Helpers ====================

  /** Parse a "file:line" breakpoint location (kept for subclasses/tests). */
  parseFileLocation(location: string): { sourcePath: string; line: number } {
    return dapHelpers.parseFileLocation(location);
  }

  /** Parse a DAP string value into a common primitive where possible. */
  parseVariableValue(value: string, type: string, variablesReference: number): unknown {
    return dapHelpers.parseVariableValue(value, type, variablesReference);
  }

  async sendDAPRequest(command: string, args?: unknown) {
    return dapHelpers.sendDAPRequest(this, command, args);
  }

  toLocalThreadId(dapThreadId: number): string {
    return dapHelpers.toLocalThreadId(dapThreadId);
  }

  toDAPThreadId(localId: string): number {
    return dapHelpers.toDAPThreadId(localId);
  }

  /** Resolve a requested exception filter against the adapter's advertised set. */
  protected resolveExceptionFilter(requested: string): string {
    return dapBreakpoints.resolveExceptionFilter(this, requested);
  }

  // Event-handler delegates retained for callers/tests that drive mapping directly.
  protected handleStoppedEvent(event: DAPEvent): void {
    dapEvents.handleStoppedEvent(this, event);
  }

  protected handleOutputEvent(event: DAPEvent): void {
    dapEvents.handleOutputEvent(this, event);
  }

  protected handleTerminatedEvent(): void {
    dapEvents.handleTerminatedEvent(this);
  }

  // ==================== Perf Target Hint ====================

  async resolvePerfTargetHint(): Promise<PerfTargetHint | null> {
    return dapMetadata.resolvePerfTargetHint(this);
  }

  supportsPerf(): boolean {
    return dapMetadata.supportsPerf(this);
  }
}