/**
 * Debug-related type definitions
 * These types are protocol-agnostic and represent common debugging concepts
 */

/** Thread information */
export interface ThreadInfo {
  id: string;
  name: string;
  state: string;
  status: string;
  isSuspended: boolean;
  isDaemon: boolean;
  priority: number;
  createdAt: Date;
}

/** Call stack frame */
export interface StackFrame {
  id: string;
  location: string;
  method: string;
  line: number;
  isNative: boolean;
}

/** Breakpoint information */
export interface BreakpointInfo {
  id: string;
  location: string;
  enabled: boolean;
  hitCount: number;
  condition?: string;
  /** DAP-style hit condition expression, when configured */
  hitCondition?: string;
}

/** Variable information */
export interface Variable {
  name: string;
  type: string;
  value: unknown;
  isPrimitive: boolean;
  isNull: boolean;
  /** Opaque object handle for nested inspection (fields/expandVariable) */
  objectId?: string;
}

/**
 * Debug event type names.
 *
 * Core names are produced by the SDK session layer; protocol passthrough
 * names (JDWP) use camelCase as well. Consumers must keep a `default` branch:
 * the union may grow as protocols add passthrough events.
 */
export type DebugEventType =
  // Core event names
  | "breakpoint"
  | "output"
  | "thread"
  | "state"
  | "error"
  | "exception"
  | "step"
  | "pause"
  | "stopped"
  | "terminated"
  | "vmDeath"
  | "exited"
  // DAP stop-state passthrough names (legacy kebab-case, kept as-is)
  | "thread-stopped"
  | "thread-suspended"
  // JDWP passthrough names (camelCase)
  | "threadStart"
  | "threadDeath"
  | "classPrepare"
  | "classUnload"
  | "classLoad"
  | "fieldAccess"
  | "fieldModification"
  | "vmStart"
  | "methodEntry"
  | "methodExit"
  // Fallback for unrecognized protocol event kinds (kind in data.eventKind)
  | "unknown";

/** Debug event */
export interface DebugEvent {
  type: DebugEventType;
  threadId: string;
  location: string;
  timestamp: Date;
  data?: unknown;
  /** Output stream for output events, when the source can distinguish it */
  stream?: "stdout" | "stderr";
  /** Origin of an output event, when the source can distinguish it */
  source?: "protocol" | "target";
}
