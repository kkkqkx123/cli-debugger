/**
 * SDK Event System
 *
 * Provides event-driven debugging with auto-polling.
 * Wraps the low-level waitForEvent() into a subscription-based model and
 * exposes an atomic "wait for the next stop" primitive for headless use.
 */

import { EventEmitter } from "node:events";
import type { DebugProtocol } from "../protocol/base.js";
import type { DebugEvent } from "../types/debug.js";
import { STOP_EVENT_TYPES } from "../daemon/eventBuffer.js";
import { DEFAULT_STOP_WAIT_TIMEOUT_MS } from "./constants.js";

// ─── Event Types ─────────────────────────────────────────────────────────────

/** Breakpoint hit event */
export interface BreakpointEvent {
  type: "breakpoint";
  id: string;
  location: string;
  threadId: string;
  timestamp: Date;
}

/** Program output event */
export interface OutputEvent {
  type: "output";
  threadId: string;
  data: string[];
  stream: "stdout" | "stderr";
}

/** Thread lifecycle event */
export interface ThreadEvent {
  type: "thread";
  threadId: string;
  action: "started" | "stopped" | "suspended" | "resumed";
}

/** State change event */
export interface StateEvent {
  type: "state";
  previous: string;
  current: string;
}

/** Error event */
export interface ErrorEvent {
  type: "error";
  code: number;
  message: string;
  context?: Record<string, unknown>;
}

/** Stop event types — events that indicate the debuggee is paused */
export type StopEventType =
  | "breakpoint"
  | "exception"
  | "step"
  | "pause"
  | "stopped"
  | "thread-stopped"
  | "thread-suspended";

/** A strongly typed stop event */
export interface StopEvent {
  type: StopEventType;
  threadId: string;
  location: string;
  timestamp: Date;
  reason?: string;
  data?: unknown;
}

/** A strongly typed termination event */
export interface TerminatedEvent {
  type: "terminated" | "vmDeath" | "exited";
  threadId?: string;
  exitCode?: number;
  timestamp: Date;
  data?: unknown;
}

/** Event map for type-safe handlers */
export interface SdkEventMap {
  breakpoint: (event: BreakpointEvent) => void;
  output: (event: OutputEvent) => void;
  thread: (event: ThreadEvent) => void;
  error: (event: ErrorEvent) => void;
  state: (event: StateEvent) => void;
  exception: (event: StopEvent) => void;
  step: (event: StopEvent) => void;
  pause: (event: StopEvent) => void;
  stopped: (event: StopEvent) => void;
  terminated: (event: TerminatedEvent) => void;
  /** JVM VM death (JDWP VM_DEATH) */
  vmDeath: (event: TerminatedEvent) => void;
  /** Target process exited */
  exited: (event: TerminatedEvent) => void;
  /** Wildcard: receives every dispatched event */
  "*": (event: DebugEvent) => void;
}

/** Options for waiting on the next stop event */
export interface WaitForStopOptions {
  /** Maximum wait in milliseconds (default: 30000; <= 0 waits forever) */
  timeoutMs?: number;
  /** @deprecated Use `timeoutMs`. Milliseconds; kept for backward compatibility. */
  timeout?: number;
  /**
   * "new" only waits for a stop after the call (default).
   * "all" returns the most recent stop immediately when one is buffered.
   */
  since?: "new" | "all";
  /** Optional cancellation signal */
  signal?: AbortSignal;
  /**
   * Baseline captured before a resume operation (continue/step/pause).
   * When set, stop events above this watermark count as "new" even if the
   * event was dispatched before waitForStop was called. Internal use.
   */
  baseline?: number;
  /**
   * Return logpoint hits as-is instead of filtering them out. Internal use:
   * `continueTo` waits for its own temporary breakpoint, which may share a
   * location with a logpoint and must not be filtered.
   */
  ignoreLogpoints?: boolean;
}

interface StopWaiter {
  baseline: number;
  resolve: (result: { event: DebugEvent; seq: number } | null) => void;
  timer: ReturnType<typeof setTimeout> | null;
  signal?: AbortSignal;
  onAbort?: () => void;
}

// ─── Event Emitter ───────────────────────────────────────────────────────────

/**
 * Debugger event emitter with auto-polling support.
 *
 * Wraps the low-level DebugProtocol.waitForEvent() and dispatches
 * events to registered handlers via the Node.js EventEmitter pattern.
 */
export class DebuggerEventEmitter extends EventEmitter {
  private polling = false;
  private stopped = false;
  private stopSequence = 0;
  private lastStop: DebugEvent | null = null;
  /** Sequence number of lastStop, used for baseline replay */
  private lastStopSeq = 0;
  private stopWaiters = new Set<StopWaiter>();
  private lifecycleHandler: ((event: DebugEvent) => void) | undefined;

  /**
   * Start polling the protocol client for events.
   * Events are dispatched to registered handlers automatically.
   */
  startPolling(client: DebugProtocol): void {
    if (this.polling) return;
    this.polling = true;
    this.stopped = false;
    this.pollLoop(client);
  }

  /**
   * Stop polling for events.
   */
  stopPolling(): void {
    this.stopped = true;
    this.polling = false;
  }

  /**
   * Whether the emitter is currently polling.
   */
  isPolling(): boolean {
    return this.polling;
  }

  /**
   * Publish an event from a non-protocol source (for example managed target
   * stdout/stderr). Runs the same dispatch path as polled events.
   */
  publish(event: DebugEvent): void {
    this.dispatch(event);
  }

  /**
   * Register a handler invoked for every dispatched event.
   * Used by the SDK to keep its lifecycle state in sync.
   */
  setLifecycleHandler(handler: ((event: DebugEvent) => void) | undefined): void {
    this.lifecycleHandler = handler;
  }

  /** Monotonic sequence number of the most recently dispatched stop event */
  get stopSequenceValue(): number {
    return this.stopSequence;
  }

  /** Most recently dispatched stop event, if any */
  get lastStopEvent(): DebugEvent | null {
    return this.lastStop;
  }

  /**
   * Wait for the next stop event.
   *
   * @param options - Wait options
   * @returns The stop event, or null on timeout/cancellation
   */
  async waitForStop(options: WaitForStopOptions = {}): Promise<DebugEvent | null> {
    const result = await this.waitForStopWithSeq(options);
    return result?.event ?? null;
  }

  /**
   * Wait for the next stop event, returning it together with its sequence
   * number so callers can continue waiting strictly after it.
   *
   * @param options - Wait options
   * @returns The stop event with its sequence number, or null on timeout
   */
  waitForStopWithSeq(
    options: WaitForStopOptions = {},
  ): Promise<{ event: DebugEvent; seq: number } | null> {
    const since = options.since ?? "new";
    if (since === "all" && this.lastStop !== null) {
      return Promise.resolve({ event: this.lastStop, seq: this.lastStopSeq });
    }

    const baseline = options.baseline ?? this.stopSequence;
    const timeout = options.timeoutMs ?? options.timeout ?? DEFAULT_STOP_WAIT_TIMEOUT_MS;

    // With an explicit baseline (captured before a resume operation) a stop
    // dispatched between that operation and this call still counts as new.
    if (this.lastStop !== null && this.lastStopSeq > baseline) {
      return Promise.resolve({ event: this.lastStop, seq: this.lastStopSeq });
    }

    return new Promise<{ event: DebugEvent; seq: number } | null>((resolve) => {
      let settled = false;

      const finish = (result: { event: DebugEvent; seq: number } | null): void => {
        if (settled) return;
        settled = true;
        if (waiter.timer !== null) clearTimeout(waiter.timer);
        if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
          waiter.signal.removeEventListener("abort", waiter.onAbort);
        }
        this.stopWaiters.delete(waiter);
        resolve(result);
      };

      const waiter: StopWaiter = {
        baseline,
        resolve: finish,
        timer: null,
      };

      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          finish(null);
          return;
        }
        waiter.signal = options.signal;
        waiter.onAbort = () => finish(null);
        options.signal.addEventListener("abort", waiter.onAbort, { once: true });
      }

      if (timeout > 0) {
        waiter.timer = setTimeout(() => finish(null), timeout);
      }

      this.stopWaiters.add(waiter);
    });
  }

  private async pollLoop(client: DebugProtocol): Promise<void> {
    let consecutiveErrors = 0;
    while (!this.stopped) {
      try {
        const event = await client.waitForEvent(200);
        consecutiveErrors = 0;
        if (event) {
          this.dispatch(event);
        }
      } catch (err) {
        // waitForEvent resolves null on timeout; a thrown error is a
        // protocol failure. Surface it unless we are shutting down.
        // Emitting "error" with no listeners throws ERR_UNHANDLED_ERROR,
        // so only emit when a handler is registered.
        if (!this.stopped && this.listenerCount("error") > 0) {
          this.emit("error", {
            type: "error",
            code: -1,
            message: err instanceof Error ? err.message : String(err),
            context: { source: "pollLoop" },
          } satisfies ErrorEvent);
        }
        consecutiveErrors++;
        // Back off after a failure so a dead connection cannot turn the
        // polling loop into a hot loop.
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(1000, 100 * consecutiveErrors)),
        );
        continue;
      }
      // Yield to the macrotask queue so clients that resolve instantly
      // cannot turn this loop into an unbounded microtask storm.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  private dispatch(raw: DebugEvent): void {
    try {
      this.lifecycleHandler?.(raw);
    } catch {
      // Lifecycle bookkeeping must not break user event delivery.
    }

    if (STOP_EVENT_TYPES.includes(raw.type)) {
      this.stopSequence += 1;
      this.lastStop = raw;
      this.lastStopSeq = this.stopSequence;
      for (const waiter of Array.from(this.stopWaiters)) {
        if (this.stopSequence > waiter.baseline) {
          waiter.resolve({ event: raw, seq: this.stopSequence });
        }
      }
    }

    // Emit type-specific event
    this.emit(raw.type, raw);
    // Deprecated legacy name compat: JDWP used snake_case "vm_death" before
    // the camelCase rename. Keep emitting the old key so listeners on it keep
    // working until the removal version.
    if (raw.type === "vmDeath" && this.listenerCount("vm_death") > 0) {
      this.emit("vm_death", raw);
    }
    // Emit wildcard event
    this.emit("*", raw);
  }

  // ─── Type-safe event registration ───

  /** Register a handler for a specific event type */
  override on<K extends keyof SdkEventMap>(event: K, handler: SdkEventMap[K]): this;
  /** Register a handler for any event type */
  override on(event: string | symbol, handler: (...args: unknown[]) => void): this;
  override on(event: string | symbol, handler: (...args: unknown[]) => void): this {
    return super.on(event, handler);
  }

  /** Remove a handler */
  override off<K extends keyof SdkEventMap>(event: K, handler: SdkEventMap[K]): this;
  override off(event: string | symbol, handler: (...args: unknown[]) => void): this;
  override off(event: string | symbol, handler: (...args: unknown[]) => void): this {
    return super.off(event, handler);
  }

  /** Register a one-time handler */
  override once<K extends keyof SdkEventMap>(event: K, handler: SdkEventMap[K]): this;
  override once(event: string | symbol, handler: (...args: unknown[]) => void): this;
  override once(event: string | symbol, handler: (...args: unknown[]) => void): this {
    return super.once(event, handler);
  }
}