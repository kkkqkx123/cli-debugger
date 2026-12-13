/**
 * DebugProtocol interface definition
 */

import type { DebugConfig } from "../types/config.js";
import type { VersionInfo, Capabilities } from "../types/metadata.js";
import type {
  ThreadInfo,
  StackFrame,
  BreakpointInfo,
  Variable,
  DebugEvent,
} from "../types/debug.js";

/**
 * Unified debugging protocol interface
 * All language plugins must implement this interface
 */
export interface DebugProtocol {
  // Lifecycle management
  connect(): Promise<void>;
  close(): Promise<void>;
  isConnected(): boolean;

  // Metadata
  version(): Promise<VersionInfo>;
  capabilities(): Promise<Capabilities>;
  protocolName(): string;
  supportedLanguages(): string[];

  // Thread management
  threads(): Promise<ThreadInfo[]>;
  stack(threadId: string): Promise<StackFrame[]>;
  threadState(threadId: string): Promise<string>;

  // Execution control
  suspend(threadId?: string): Promise<void>;
  resume(threadId?: string): Promise<void>;
  stepInto(threadId: string): Promise<void>;
  stepOver(threadId: string): Promise<void>;
  stepOut(threadId: string): Promise<void>;

  // Breakpoint management
  /**
   * Set a breakpoint.
   *
   * Cross-protocol notes for unified-interface consumers:
   * - `condition`: DAP-based clients forward the expression to the adapter
   *   (fail-closed: evaluation errors never trigger a stop), while CDP-based
   *   clients re-evaluate the condition on every hit client-side
   *   (fail-open: evaluation errors stop the target).
   * - `hitCount` maps to the exact-nth-hit hit condition `=${n}`; the
   *   observed count is exposed via `breakpoints()`. Some protocols
   *   simulate this client-side.
   * - `type` support varies by protocol: unsupported kinds (e.g. field
   *   access on DAP/CDP) fall back to line breakpoints or throw.
   */
  setBreakpoint(
    location: string,
    condition?: string,
    type?:
      | 'line'
      | 'method-entry'
      | 'method-exit'
      | 'exception'
      | 'field-access'
      | 'field-modify'
      | 'class-load'
      | 'class-unload'
      | 'thread-start'
      | 'thread-death',
    hitCount?: number,
  ): Promise<string>;
  removeBreakpoint(id: string): Promise<void>;
  clearBreakpoints(): Promise<void>;
  breakpoints(): Promise<BreakpointInfo[]>;

  // Variable inspection
  locals(threadId: string, frameIndex: number): Promise<Variable[]>;
  fields(objectId: string): Promise<Variable[]>;
  setField(objectId: string, fieldId: string, value: unknown): Promise<void>;

  // Event handling
  waitForEvent(timeout?: number): Promise<DebugEvent | null>;
}

/**
 * Optional event-push capability. Implementations that can hand decoded
 * events directly to a consumer (instead of queueing them for
 * `waitForEvent` polling) accept a handler via `setEventHandler`; a `null`
 * handler restores queueing semantics. While a handler is registered,
 * events are delivered exclusively to it and `waitForEvent`/`drainEvents`
 * see no events.
 */
export interface EventPushCapable {
  setEventHandler(handler: ((event: DebugEvent) => void) | null): void;
}

/** Type guard for the optional event-push capability */
export function isEventPushCapable(client: unknown): client is EventPushCapable {
  return (
    typeof client === "object" &&
    client !== null &&
    typeof (client as EventPushCapable).setEventHandler === "function"
  );
}

/** Plugin factory function type */
export type ProtocolFactory = (config: DebugConfig) => DebugProtocol;

/** Release maturity of a protocol implementation */
export type ProtocolMaturity = "stable" | "experimental";

/**
 * Optional registration metadata describing how mature a protocol
 * implementation is. Experimental protocols warn users that behavior
 * may change without a major release.
 */
export interface ProtocolMetadata {
  /** Maturity level; defaults to "stable" when omitted */
  maturity?: ProtocolMaturity;
}
