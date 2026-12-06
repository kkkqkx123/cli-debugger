/**
 * Remote Protocol Adapter
 *
 * A `DebugProtocol` implementation that forwards every call to a
 * DaemonServer over IPC. This lets CLI and SDK code operate on a
 * daemon-hosted session transparently: no call-site changes are needed.
 */

import type { DebugProtocol } from "../protocol/base.js";
import type {
  EvalOptions,
  ExtendedBreakpointInfo,
  TypeInfo,
  SymbolInfo,
  TargetMetadata,
  ThreadBatchInfo,
  ExpandedVariable,
} from "../protocol/extended.js";
import type { DebugConfig } from "../types/config.js";
import type { SessionCapabilities } from "./backend.js";
import type { VersionInfo, Capabilities } from "../types/metadata.js";
import type {
  ThreadInfo,
  StackFrame,
  BreakpointInfo,
  Variable,
  DebugEvent,
} from "../types/debug.js";
import { DaemonClient, DaemonError } from "./client.js";
import { DaemonCommands } from "./protocol.js";

// ─── Session Metadata ────────────────────────────────────────────────────────

/** Metadata returned by the daemon when a remote session is created or attached */
export interface RemoteSessionMeta {
  sessionId: string;
  protocol: string;
  languages: string[];
  connected: boolean;
  /** Target host the session is attached to (from the stored config) */
  host?: string;
  /** Target port the session is attached to (from the stored config) */
  port?: number;
  /** The full debug config stored on the daemon side (attach only) */
  config?: DebugConfig;
  /** Active thread persisted by the daemon */
  activeThreadId?: string;
  /** Active stack frame persisted by the daemon */
  activeFrameIndex?: number;
  /** Capabilities reported by the daemon backend */
  capabilities?: SessionCapabilities;
}

// ─── DaemonProtocolClient ────────────────────────────────────────────────────

/**
 * DebugProtocol adapter backed by a daemon session.
 *
 * Synchronous metadata methods (protocolName/supportedLanguages/isConnected)
 * return cached values captured at session creation; stateful calls are
 * forwarded to the daemon via the generic `invoke` command.
 */
export class DaemonProtocolClient implements DebugProtocol {
  private closed = false;

  constructor(
    private daemon: DaemonClient,
    private meta: RemoteSessionMeta,
  ) {}

  /** Session ID on the daemon side */
  get daemonSessionId(): string {
    return this.meta.sessionId;
  }

  connect(): Promise<void> {
    return Promise.resolve();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.daemon.request(DaemonCommands.stop, {}, this.meta.sessionId);
    } finally {
      this.daemon.notifySessionClosed(this.meta.sessionId);
    }
  }

  isConnected(): boolean {
    return !this.closed && this.meta.connected;
  }

  protocolName(): string {
    return this.meta.protocol;
  }

  supportedLanguages(): string[] {
    return [...this.meta.languages];
  }

  version(): Promise<VersionInfo> {
    return this.invoke("version") as Promise<VersionInfo>;
  }

  capabilities(): Promise<Capabilities> {
    return this.invoke("capabilities") as Promise<Capabilities>;
  }

  threads(): Promise<ThreadInfo[]> {
    return this.invoke("threads") as Promise<ThreadInfo[]>;
  }

  stack(threadId: string): Promise<StackFrame[]> {
    return this.invoke("stack", [threadId]) as Promise<StackFrame[]>;
  }

  threadState(threadId: string): Promise<string> {
    return this.invoke("threadState", [threadId]) as Promise<string>;
  }

  suspend(threadId?: string): Promise<void> {
    return this.invoke("suspend", [threadId]) as Promise<void>;
  }

  resume(threadId?: string): Promise<void> {
    return this.invoke("resume", [threadId]) as Promise<void>;
  }

  stepInto(threadId: string): Promise<void> {
    return this.invoke("stepInto", [threadId]) as Promise<void>;
  }

  stepOver(threadId: string): Promise<void> {
    return this.invoke("stepOver", [threadId]) as Promise<void>;
  }

  stepOut(threadId: string): Promise<void> {
    return this.invoke("stepOut", [threadId]) as Promise<void>;
  }

  setBreakpoint(
    location: string,
    condition?: string,
    type?: Parameters<DebugProtocol["setBreakpoint"]>[2],
    hitCount?: number,
  ): Promise<string> {
    return this.invoke("setBreakpoint", [
      location,
      condition,
      type,
      hitCount,
    ]) as Promise<string>;
  }

  removeBreakpoint(id: string): Promise<void> {
    return this.invoke("removeBreakpoint", [id]) as Promise<void>;
  }

  clearBreakpoints(): Promise<void> {
    return this.invoke("clearBreakpoints") as Promise<void>;
  }

  breakpoints(): Promise<BreakpointInfo[]> {
    return this.invoke("breakpoints") as Promise<BreakpointInfo[]>;
  }

  locals(threadId: string, frameIndex: number): Promise<Variable[]> {
    return this.invoke("locals", [threadId, frameIndex]) as Promise<Variable[]>;
  }

  fields(objectId: string): Promise<Variable[]> {
    return this.invoke("fields", [objectId]) as Promise<Variable[]>;
  }

  setField(objectId: string, fieldId: string, value: unknown): Promise<void> {
    return this.invoke("setField", [objectId, fieldId, value]) as Promise<void>;
  }

  async waitForEvent(timeout?: number): Promise<DebugEvent | null> {
    return (await this.daemon.request(
      DaemonCommands.waitForEvent,
      { timeoutMs: timeout ?? 0 },
      this.meta.sessionId,
    )) as DebugEvent | null;
  }

  /**
   * Extended: expression evaluation forwarded to the remote protocol.
   * Unsupported protocols surface the error through `result.error`; daemon
   * command failures additionally carry their `DaemonError.code` in
   * `errorCode` so callers can distinguish e.g. method_not_allowed from
   * session_not_found programmatically.
   */
  async eval(
    expression: string,
    threadId: string,
    frameIndex: number,
    options?: EvalOptions,
  ): Promise<{ value: string; type?: string; error: string | null; errorCode?: string }> {
    try {
      return (await this.invoke("eval", [expression, threadId, frameIndex, options])) as {
        value: string;
        type?: string;
        error: string | null;
      };
    } catch (err) {
      return {
        value: "",
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof DaemonError ? { errorCode: err.code } : {}),
      };
    }
  }

  /**
   * Extended: enable/disable breakpoint forwarded to the remote protocol.
   */
  enableBreakpoint(id: string): Promise<void> {
    return this.invoke("enableBreakpoint", [id]) as Promise<void>;
  }

  disableBreakpoint(id: string): Promise<void> {
    return this.invoke("disableBreakpoint", [id]) as Promise<void>;
  }

  getBreakpointInfo(id: string): Promise<ExtendedBreakpointInfo> {
    return this.invoke("getBreakpointInfo", [id]) as Promise<ExtendedBreakpointInfo>;
  }

  getTypeInfo(
    typeName: string,
    includeFields?: boolean,
    includeTemplateArgs?: boolean,
  ): Promise<TypeInfo> {
    return this.invoke("getTypeInfo", [
      typeName,
      includeFields,
      includeTemplateArgs,
    ]) as Promise<TypeInfo>;
  }

  getSymbol(
    threadId: string,
    frameIndex: number,
    symbolName?: string,
    fuzzyMatch?: boolean,
  ): Promise<SymbolInfo> {
    return this.invoke("getSymbol", [
      threadId,
      frameIndex,
      symbolName,
      fuzzyMatch,
    ]) as Promise<SymbolInfo>;
  }

  getTargetMetadata(): Promise<TargetMetadata> {
    return this.invoke("getTargetMetadata") as Promise<TargetMetadata>;
  }

  getThreadBatchInfo(threadId: string): Promise<ThreadBatchInfo> {
    return this.invoke("getThreadBatchInfo", [threadId]) as Promise<ThreadBatchInfo>;
  }

  expandVariable(objectId: string, depth?: number): Promise<ExpandedVariable[]> {
    return this.invoke("expandVariable", [objectId, depth]) as Promise<ExpandedVariable[]>;
  }

  supportsFeature(feature: string): boolean {
    return [
      "eval",
      "enableDisableBreakpoint",
      "extendedBreakpointInfo",
      "typeInfo",
      "symbolInfo",
      "targetMetadata",
      "threadBatchInfo",
      "expandVariable",
    ].includes(feature);
  }

  private invoke(method: string, args: unknown[] = []): Promise<unknown> {
    return this.daemon.request(
      DaemonCommands.invoke,
      { method, args },
      this.meta.sessionId,
    );
  }
}

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Create a client factory that starts daemon-hosted sessions.
 * Use with `SessionManager.setClientFactory()` to make the entire CLI
 * transparently operate in daemon mode.
 *
 * @param daemon - Connected DaemonClient
 * @returns A factory compatible with SessionManager's injection point
 */
export function remoteClientFactory(
  daemon: DaemonClient,
): (config: DebugConfig) => Promise<DebugProtocol> {
  return async (config: DebugConfig) => {
    const meta = (await daemon.request(DaemonCommands.debug, { config })) as RemoteSessionMeta;
    return new DaemonProtocolClient(daemon, meta);
  };
}
