/**
 * Daemon IPC protocol definitions
 *
 * Message envelope shared by DaemonServer and DaemonClient,
 * plus value serialization helpers that preserve Date instances
 * across the JSON transport.
 */

import { FeatureNames } from "../protocol/extended.js";
import type { FeatureName } from "../protocol/extended.js";

// ─── Message Envelope ────────────────────────────────────────────────────────

/**
 * IPC protocol version, fixed at 1 for the open beta.
 * Old data or old clients are never accepted: any mismatch is rejected with
 * `protocol_mismatch` instead of being migrated. This value must not be bumped.
 */
export const PROTOCOL_VERSION = 1;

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
  error?: {
    code: string;
    message: string;
    /** Present when the failure was an APIError forwarded from the protocol layer */
    errorType?: string;
    errorCode?: number;
    context?: Record<string, unknown>;
  };
  /** Latest event-buffer sequence number for the addressed session */
  seq?: number;
}

/** Daemon command names */
export const DaemonCommands = {
  hello: "hello",
  ping: "ping",
  status: "status",
  shutdown: "shutdown",
  sessions: "sessions",
  debug: "debug",
  attach: "attach",
  stop: "stop",
  state: "state",
  seq: "seq",
  invoke: "invoke",
  waitForEvent: "waitForEvent",
  await: "await",
  awaitCancel: "awaitCancel",
  logpointContinue: "logpointContinue",
  events: "events",
  output: "output",
  perfRun: "perfRun",
  perfResolveTarget: "perfResolveTarget",
  perfArtifact: "perfArtifact",
  perfWatchStart: "perfWatchStart",
  perfWatchPoll: "perfWatchPoll",
  perfWatchStop: "perfWatchStop",
} as const;

/** How the await command resolves its starting sequence watermark. */
export type AwaitMode = "since" | "new" | "all";

/** One entry of the declarative invoke surface */
export interface InvokeMethodSpec {
  /** Method name allowed in the invoke command */
  method: string;
  /**
   * Extended feature (FeatureNames) the target session must support.
   * Sessions lacking the feature are rejected with `unsupported_operation`
   * before the call reaches the protocol client. Methods routed through
   * daemon-side overrides (enable/disable breakpoint) deliberately have no
   * feature gate: the SessionManager simulates them for every protocol.
   */
  requiresFeature?: FeatureName;
}

/**
 * Declarative invoke surface, checked by the daemon before dispatching to a
 * session client. `INVOKE_WHITELIST` is derived from this list.
 */
export const INVOKE_METHODS: readonly InvokeMethodSpec[] = [
  { method: "threads" },
  { method: "stack" },
  { method: "threadState" },
  { method: "suspend" },
  { method: "resume" },
  { method: "stepInto" },
  { method: "stepOver" },
  { method: "stepOut" },
  { method: "setBreakpoint" },
  { method: "removeBreakpoint" },
  { method: "clearBreakpoints" },
  { method: "breakpoints" },
  { method: "locals" },
  { method: "fields" },
  { method: "setField" },
  { method: "version" },
  { method: "capabilities" },
  { method: "protocolName" },
  { method: "supportedLanguages" },
  { method: "isConnected" },
  { method: "eval", requiresFeature: FeatureNames.Eval },
  { method: "enableBreakpoint" },
  { method: "disableBreakpoint" },
  { method: "getBreakpointInfo", requiresFeature: FeatureNames.ExtendedBreakpointInfo },
  { method: "expandVariable", requiresFeature: FeatureNames.ExpandVariable },
  { method: "getTargetMetadata", requiresFeature: FeatureNames.TargetMetadata },
  { method: "getTypeInfo", requiresFeature: FeatureNames.TypeInfo },
  { method: "getSymbol", requiresFeature: FeatureNames.SymbolInfo },
  { method: "getThreadBatchInfo", requiresFeature: FeatureNames.ThreadBatchInfo },
  { method: "resolvePerfTargetHint" },
  { method: "supportsPerf" },
] as const;

/** Methods allowed to be invoked on a session client via the Invoke command */
export const INVOKE_WHITELIST: readonly string[] = INVOKE_METHODS.map(
  (spec) => spec.method,
);

// ─── Value Serialization ─────────────────────────────────────────────────────

const DATE_TAG = "__date";
const BIGINT_TAG = "__bigint";
const UNDEFINED_TAG = "__undefined";
const CYCLE_TAG = "__cycle";

interface TaggedDate {
  __date: string;
}

interface TaggedBigInt {
  __bigint: string;
}

interface TaggedUndefined {
  __undefined: true;
}

interface TaggedCycle {
  __cycle: true;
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

function isTaggedBigInt(value: unknown): value is TaggedBigInt {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    BIGINT_TAG in value &&
    typeof (value as Record<string, unknown>)[BIGINT_TAG] === "string"
  );
}

function isTaggedUndefined(value: unknown): value is TaggedUndefined {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    UNDEFINED_TAG in value &&
    (value as Record<string, unknown>)[UNDEFINED_TAG] === true
  );
}

function isTaggedCycle(value: unknown): value is TaggedCycle {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    CYCLE_TAG in value &&
    (value as Record<string, unknown>)[CYCLE_TAG] === true
  );
}

/**
 * Recursively convert values that JSON cannot represent (Date, bigint,
 * undefined, cycles) into tagged objects for transport.
 */
export function serializeValue(value: unknown): unknown {
  return serializeInternal(value, new WeakSet<object>());
}

function serializeInternal(value: unknown, seen: WeakSet<object>): unknown {
  if (value instanceof Date) {
    return { [DATE_TAG]: value.toISOString() };
  }
  if (typeof value === "bigint") {
    return { [BIGINT_TAG]: value.toString() };
  }
  if (value === undefined) {
    return { [UNDEFINED_TAG]: true };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return { [CYCLE_TAG]: true };
    seen.add(value);
    const out = value.map((v) => serializeInternal(v, seen));
    seen.delete(value);
    return out;
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return { [CYCLE_TAG]: true };
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = serializeInternal(v, seen);
    }
    seen.delete(value);
    return out;
  }
  return value;
}

/**
 * Recursively restore Date/bigint/undefined values from tagged objects.
 */
export function deserializeValue(value: unknown): unknown {
  if (isTaggedDate(value)) {
    return new Date(value[DATE_TAG]);
  }
  if (isTaggedBigInt(value)) {
    try {
      return BigInt(value[BIGINT_TAG]);
    } catch {
      return value[BIGINT_TAG];
    }
  }
  if (isTaggedUndefined(value)) {
    return undefined;
  }
  if (isTaggedCycle(value)) {
    return undefined;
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
