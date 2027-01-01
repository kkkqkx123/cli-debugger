/**
 * SDK watch scaffolding
 *
 * Extracted from the `Debugger` class: the interval/timeout polling loop is
 * independent of debugger state, so it lives here as a reusable helper. The
 * class delegates to it, keeping the public behavior unchanged.
 */

import type { WatchHandle } from "./debugger-types.js";

/**
 * Run `poll` on an interval until cancelled or expired.
 *
 * Poll errors are ignored (transient state during suspend/resume is expected),
 * and the watch auto-expires after `timeout` milliseconds when `timeout > 0`.
 */
export function startWatch(
  poll: () => Promise<void>,
  opts: { interval: number; timeout: number },
): WatchHandle {
  let active = true;
  let timer: ReturnType<typeof setInterval> | null = null;

  const wrappedPoll = async () => {
    if (!active) return;
    try {
      await poll();
    } catch {
      // Ignore poll errors
    }
  };

  timer = setInterval(wrappedPoll, opts.interval);

  if (opts.timeout > 0) {
    setTimeout(() => {
      if (active) {
        active = false;
        if (timer) clearInterval(timer);
      }
    }, opts.timeout);
  }

  return {
    cancel: () => {
      active = false;
      if (timer) clearInterval(timer);
    },
    get active() {
      return active;
    },
  };
}
