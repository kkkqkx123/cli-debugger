/**
 * Debugger SDK — public option and result types
 *
 * Extracted from the monolithic `debugger.ts` so the public type surface can
 * evolve and be reviewed independently of the class implementation. These
 * declarations are re-exported from `debugger.ts`, so existing imports keep
 * working unchanged.
 */

/** Options for connecting through the daemon */
export interface DaemonConnectOptions {
  /** Start a daemon automatically when the endpoint is unavailable */
  autoStart?: boolean;
}

/** Options for variable/expression watching */
export interface WatchOptions {
  /** Poll interval in milliseconds (default: 200 for variables, 500 for expressions) */
  intervalMs?: number;
  /**
   * Watch expiry timeout in milliseconds; <= 0 keeps the watch alive
   * indefinitely (default: 30000)
   */
  timeoutMs?: number;
  /** @deprecated Use `intervalMs`. Milliseconds; kept for backward compatibility. */
  interval?: number;
  /** @deprecated Use `timeoutMs`. Milliseconds; kept for backward compatibility. */
  timeout?: number;
  threadId?: string;
  frameIndex?: number;
}

/** Handle returned by watchVariable/watchExpression for cancellation */
export interface WatchHandle {
  /** Cancel the watch */
  cancel(): void;
  /** Whether the watch is still active */
  active: boolean;
}

/** Options for breakpoint setting */
export interface BreakpointOptions {
  condition?: string;
  /** Stop on the Nth hit (protocol dependent) */
  hitCount?: number;
  type?:
    | "line"
    | "method-entry"
    | "method-exit"
    | "exception"
    | "field-access"
    | "field-modify"
    | "class-load"
    | "class-unload"
    | "thread-start"
    | "thread-death";
}

/** Options for disconnecting from a session */
export interface DisconnectOptions {
  /** Keep the daemon-hosted session alive (daemon mode only) */
  keepSession?: boolean;
  /** Stop an SDK-managed target process (default: true) */
  terminateTarget?: boolean;
}

/** Options for variable inspection */
export interface InspectOptions {
  threadId?: string;
  frameIndex?: number;
  depth?: number;
}

/** Options for continue-to-location */
export interface ContinueToOptions {
  /** Timeout for the stop wait in milliseconds (default: 30000) */
  timeoutMs?: number;
  /** @deprecated Use `timeoutMs`. Milliseconds; kept for backward compatibility. */
  timeout?: number;
  /** Optional breakpoint condition */
  condition?: string;
  /** Thread to continue (defaults to the active thread) */
  threadId?: string;
}

/** Serializable snapshot of a breakpoint for export/restore */
export interface SavedBreakpoint {
  location: string;
  condition?: string;
  hitCount?: number;
  enabled?: boolean;
}

/** Aggregated hit statistics for a breakpoint */
export interface BreakpointHitStat {
  id: string;
  location: string;
  hitCount: number;
  hitCondition?: string;
  enabled: boolean;
}

/** A single daemon/session listing entry surfaced by the SDK */
export interface SdkSessionInfo {
  id: string;
  protocol: string;
  target: string;
  status?: string;
  activeThreadId?: string;
  createdAt?: Date;
}

/** Options for data breakpoints */
export interface DataBreakpointOptions {
  condition?: string;
  hitCount?: number;
}

/** Options for symbol lookup (preferred over positional arguments) */
export interface SymbolQueryOptions {
  threadId?: string;
  frameIndex?: number;
  symbolName?: string;
  fuzzyMatch?: boolean;
}

/** Options for type information lookup (preferred over positional flags) */
export interface TypeInfoOptions {
  includeFields?: boolean;
  includeTemplateArgs?: boolean;
}

/** Options for local variable inspection (preferred over positional arguments) */
export interface LocalsOptions {
  threadId?: string;
  frameIndex?: number;
}
