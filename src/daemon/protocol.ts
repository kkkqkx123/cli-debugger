/**
 * Daemon IPC protocol definitions
 *
 * Message envelope shared by DaemonServer and DaemonClient,
 * plus value serialization helpers that preserve Date instances
 * across the JSON transport.
 */

// ─── Message Envelope ────────────────────────────────────────────────────────

/** Request sent by a client to the daemon */
export interface IpcRequest {
  id: number;
  command: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

/** Response returned by the daemon for a request */
export interface IpcResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
  /** Latest event-buffer sequence number for the addressed session */
  seq?: number;
}

/** Daemon command names */
export const DaemonCommands = {
  ping: "ping",
  status: "status",
  shutdown: "shutdown",
  sessions: "sessions",
  debug: "debug",
  attach: "attach",
  stop: "stop",
  state: "state",
  invoke: "invoke",
  waitForEvent: "waitForEvent",
  await: "await",
  events: "events",
  output: "output",
} as const;

/** Methods allowed to be invoked on a session client via the Invoke command */
export const INVOKE_WHITELIST: readonly string[] = [
  "threads",
  "stack",
  "threadState",
  "suspend",
  "resume",
  "stepInto",
  "stepOver",
  "stepOut",
  "setBreakpoint",
  "removeBreakpoint",
  "clearBreakpoints",
  "breakpoints",
  "locals",
  "fields",
  "setField",
  "version",
  "capabilities",
  "protocolName",
  "supportedLanguages",
  "isConnected",
  "eval",
  "enableBreakpoint",
  "disableBreakpoint",
  "getBreakpointInfo",
  "expandVariable",
  "getTargetMetadata",
  "getTypeInfo",
  "getSymbol",
  "getThreadBatchInfo",
] as const;

// ─── Value Serialization ─────────────────────────────────────────────────────

const DATE_TAG = "__date";

interface TaggedDate {
  __date: string;
}

function isTaggedDate(value: unknown): value is TaggedDate {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    DATE_TAG in value &&
    typeof (value as Record<string, unknown>)[DATE_TAG] === "string"
  );
}

/**
 * Recursively convert Date instances into tagged objects for JSON transport.
 */
export function serializeValue(value: unknown): unknown {
  if (value instanceof Date) {
    return { [DATE_TAG]: value.toISOString() };
  }
  if (Array.isArray(value)) {
    return value.map((v) => serializeValue(v));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = serializeValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Recursively restore Date instances from tagged objects.
 */
export function deserializeValue(value: unknown): unknown {
  if (isTaggedDate(value)) {
    return new Date(value[DATE_TAG]);
  }
  if (Array.isArray(value)) {
    return value.map((v) => deserializeValue(v));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = deserializeValue(v);
    }
    return out;
  }
  return value;
}
