/**
 * Event Buffer
 *
 * Bounded, sequence-numbered buffer for debug events.
 * Enables the daemon to retain events (breakpoint hits, program output,
 * stop events) even when no client is connected, and provides the
 * `await` primitive for waiting on the next stop event.
 */

import type { DebugEvent } from "../types/debug.js";

/** Event types that indicate the debuggee has stopped */
export const STOP_EVENT_TYPES: readonly string[] = [
  "breakpoint",
  "exception",
  "step",
  "pause",
  "stopped",
  "thread-stopped",
  "thread-suspended",
  "terminated",
  "vm_death",
] as const;

/** A buffered event with its monotonic sequence number */
export interface BufferedEvent {
  seq: number;
  event: DebugEvent;
}

/** Default maximum number of events retained */
const DEFAULT_CAPACITY = 1000;

/** A registered stop-event waiter that can be cancelled via abort */
interface StopWaiter {
  afterSeq: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Set while the waiter is still pending; null once settled */
  finish: ((value: BufferedEvent | null) => void) | null;
  onAbort: (() => void) | null;
}

/**
 * Bounded, in-memory buffer for debug events.
 *
 * Every buffered event carries a monotonic sequence number so that
 * independent consumers can query `since(seq)` for incremental delivery.
 * When capacity is exceeded the oldest events are evicted, but sequence
 * numbers remain monotonically increasing.
 */
export class EventBuffer {
  private events: BufferedEvent[] = [];
  private nextSeq = 1;
  private capacity: number;
  private droppedCount = 0;
  private stopWaiters: StopWaiter[] = [];
  private anyWaiters: Array<{
    resolve: (e: BufferedEvent | null) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(capacity: number = DEFAULT_CAPACITY) {
    this.capacity = capacity > 0 ? capacity : DEFAULT_CAPACITY;
  }

  /**
   * Append an event to the buffer.
   * @param event - The debug event to buffer
   * @returns The buffered event with its assigned sequence number
   */
  push(event: DebugEvent): BufferedEvent {
    const buffered: BufferedEvent = { seq: this.nextSeq++, event };
    this.events.push(buffered);
    while (this.events.length > this.capacity) {
      this.events.shift();
      this.droppedCount++;
    }
    this.notifyWaiters(buffered);
    return buffered;
  }

  /**
   * Get all buffered events with a sequence number greater than `seq`.
   * @param seq - Sequence watermark (events at or before this are excluded)
   */
  since(seq: number): BufferedEvent[] {
    return this.events.filter((e) => e.seq > seq);
  }

  /**
   * Get the most recently buffered event, if any.
   */
  latest(): BufferedEvent | undefined {
    return this.events[this.events.length - 1];
  }

  /**
   * Number of events currently buffered.
   */
  size(): number {
    return this.events.length;
  }

  /**
   * Number of events evicted because the buffer was full.
   */
  get dropped(): number {
    return this.droppedCount;
  }

  /**
   * Remove all buffered events.
   * Sequence numbers remain monotonically increasing.
   */
  clear(): void {
    this.events = [];
  }

  /**
   * Wait for the next stop event with a sequence number greater than `afterSeq`.
   * Resolves immediately if such an event is already buffered.
   * @param afterSeq - Sequence watermark
   * @param timeoutMs - Maximum time to wait in milliseconds
   * @param signal - Optional cancellation signal; aborting resolves with null
   * @returns The stop event, or null on timeout/cancellation
   */
  waitForStop(
    afterSeq: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BufferedEvent | null> {
    const existing = this.events.find(
      (e) => e.seq > afterSeq && STOP_EVENT_TYPES.includes(e.event.type),
    );
    if (existing) return Promise.resolve(existing);
    if (timeoutMs <= 0) return Promise.resolve(null);
    if (signal?.aborted) return Promise.resolve(null);

    return new Promise<BufferedEvent | null>((resolve) => {
      const waiter: StopWaiter = {
        afterSeq,
        timer: null,
        finish: null,
        onAbort: null,
      };

      const finish = (value: BufferedEvent | null): void => {
        if (waiter.finish === null) return;
        waiter.finish = null;
        if (waiter.timer !== null) clearTimeout(waiter.timer);
        if (waiter.onAbort !== null && signal !== undefined) {
          signal.removeEventListener("abort", waiter.onAbort);
        }
        resolve(value);
      };
      waiter.finish = finish;

      waiter.timer = setTimeout(() => {
        this.removeStopWaiter(waiter);
        finish(null);
      }, timeoutMs);

      if (signal !== undefined) {
        waiter.onAbort = () => {
          this.removeStopWaiter(waiter);
          finish(null);
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }

      this.stopWaiters.push(waiter);
    });
  }

  /**
   * Wait for the next event of any type.
   * @param timeoutMs - Maximum time to wait in milliseconds
   * @returns The next buffered event, or null on timeout
   */
  waitForAny(timeoutMs: number): Promise<BufferedEvent | null> {
    if (timeoutMs <= 0) return Promise.resolve(null);

    return new Promise<BufferedEvent | null>((resolve) => {
      const timer = setTimeout(() => {
        const index = this.anyWaiters.indexOf(waiter);
        if (index >= 0) this.anyWaiters.splice(index, 1);
        resolve(null);
      }, timeoutMs);
      const waiter = { resolve, timer };
      this.anyWaiters.push(waiter);
    });
  }

  private notifyWaiters(buffered: BufferedEvent): void {
    const isStop = STOP_EVENT_TYPES.includes(buffered.event.type);

    if (isStop) {
      const matched = this.stopWaiters.filter((w) => buffered.seq > w.afterSeq);
      for (const w of matched) {
        this.removeStopWaiter(w);
        w.finish?.(buffered);
      }
    }

    // Single consumer: only the earliest waiter receives this event so
    // concurrent consumers do not double-consume the same event.
    const waiter = this.anyWaiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(buffered);
    }
  }

  private removeStopWaiter(waiter: StopWaiter): void {
    const index = this.stopWaiters.indexOf(waiter);
    if (index >= 0) this.stopWaiters.splice(index, 1);
    if (waiter.timer !== null) clearTimeout(waiter.timer);
  }
}
