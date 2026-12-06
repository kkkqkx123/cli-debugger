/**
 * Shared event pump for protocol clients.
 *
 * Provides the bounded queue, waiter wakeup, push-consumer mode and
 * stop-event filtering that the DAP-based and CDP-based clients both
 * need, so the two implementations do not drift apart.
 */

import type { DebugEvent } from "../types/debug.js";

/** Event types treated as "stop" events by waitForStopEvent */
const STOP_TYPES = new Set(["breakpoint", "step", "pause", "exception", "stopped", "terminated"]);

/** Default upper bound for the event queue */
export const DEFAULT_MAX_EVENT_QUEUE = 1000;

/**
 * Bounded event queue with waiter wakeup and an optional push consumer.
 *
 * While a consumer is registered via setEventHandler, enqueued events are
 * delivered straight to it and never enter the queue; passing null restores
 * waitForEvent/drainEvents semantics. Consumer failures must not break the
 * producer pipeline, so they are swallowed.
 */
export class EventChannel {
  private queue: DebugEvent[] = [];
  private waiters: Array<{ wake: () => void; timer: ReturnType<typeof setTimeout> }> = [];
  private handler: ((event: DebugEvent) => void) | null = null;
  private readonly maxQueue: number;

  constructor(maxQueue: number = DEFAULT_MAX_EVENT_QUEUE) {
    this.maxQueue = maxQueue;
  }

  /**
   * Deliver an event: straight to the push consumer when one is set,
   * otherwise enqueue (bounded, dropping the oldest) and wake waiters.
   */
  enqueue(event: DebugEvent): void {
    if (this.handler !== null) {
      try {
        this.handler(event);
      } catch {
        // Swallow consumer errors; the session keeps processing events.
      }
      return;
    }
    if (this.queue.length >= this.maxQueue) {
      this.queue.shift();
    }
    this.queue.push(event);
    this.wakeWaiters();
  }

  /**
   * Resolve the next queued event, sleeping until one arrives, the
   * connection drops or the deadline expires. Returns null on timeout.
   * Waiters must re-check queue state after waking (the wakeup carries
   * no payload).
   */
  async waitForEvent(timeoutMs: number, isConnected: () => boolean): Promise<DebugEvent | null> {
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      const event = this.queue.shift();
      if (event) {
        return event;
      }
      if (!isConnected()) return null;
      await this.waitForChange(timeoutMs - (Date.now() - startTime));
    }
    return null;
  }

  /**
   * Wait for the next stop-type event (breakpoint/step/pause/exception/
   * stopped/terminated), skipping output and state chatter. Skipped events
   * are preserved in their original order for later waitForEvent consumers;
   * re-queued skipped events do not wake waiters, so consumers that are
   * still filtering cannot observe their own replay.
   */
  async waitForStopEvent(timeoutMs: number, isConnected: () => boolean): Promise<DebugEvent | null> {
    const startTime = Date.now();
    const skipped: DebugEvent[] = [];
    while (Date.now() - startTime < timeoutMs) {
      const event = this.queue.shift() ?? null;
      if (event === null) {
        if (!isConnected()) break;
        await this.waitForChange(timeoutMs - (Date.now() - startTime));
        continue;
      }
      if (!STOP_TYPES.has(event.type)) {
        skipped.push(event);
        continue;
      }
      this.queue.unshift(...skipped);
      return event;
    }
    this.queue.unshift(...skipped);
    return null;
  }

  /** Drain all queued events without waiting. */
  drain(): DebugEvent[] {
    return this.queue.splice(0);
  }

  /**
   * Register an event-push consumer (EventPushCapable). Passing null
   * restores waitForEvent/drainEvents semantics.
   */
  setEventHandler(handler: ((event: DebugEvent) => void) | null): void {
    this.handler = handler;
  }

  /** Drop queued events and wake all pending waiters (session teardown). */
  reset(): void {
    this.queue = [];
    this.wakeWaiters();
  }

  /**
   * Resolve when the queue changes (event enqueued) or the timeout expires.
   */
  private waitForChange(timeoutMs: number): Promise<void> {
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiter = {
        wake: () => {
          clearTimeout(waiter.timer);
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          resolve();
        },
        timer: setTimeout(() => {}, 0) as ReturnType<typeof setTimeout>,
      };
      waiter.timer = setTimeout(waiter.wake, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** Wake all pending event waiters so they re-check queue/connection state */
  private wakeWaiters(): void {
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) waiter.wake();
  }
}
