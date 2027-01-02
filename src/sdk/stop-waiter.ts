/**
 * Stop-waiting collaborator for the {@link Debugger} SDK facade.
 *
 * Encapsulates the watermark bookkeeping and the local/daemon wait loops that
 * implement `waitForStop`. Extracted from `Debugger` so the facade keeps only
 * a thin delegating surface.
 */

import { commandError, ErrorCodes } from "../protocol/errors.js";
import type { DebugEvent } from "../types/debug.js";
import type { DaemonClient } from "../daemon/index.js";
import type { DebuggerEventEmitter, WaitForStopOptions } from "./events.js";
import { DEFAULT_STOP_WAIT_TIMEOUT_MS } from "./constants.js";

export interface StopWaiterHost {
  isConnected(): boolean;
  getDaemon(): DaemonClient | null;
  getEvents(): DebuggerEventEmitter;
  isLogpointLocation(location: string): boolean;
  getCurrentSessionId(): string | undefined;
  handleProtocolEvent(event: DebugEvent): void;
}

export class StopWaiter {
  private watermark: number | null = null;

  constructor(private readonly host: StopWaiterHost) {}

  /**
   * Capture an event-buffer watermark before an operation that may stop the
   * target, so a subsequent waitForStop() cannot miss a stop dispatched or
   * buffered in between. Failures fall back to call-time semantics.
   */
  async capture(): Promise<void> {
    const daemon = this.host.getDaemon();
    if (daemon !== null) {
      if (typeof daemon.latestSeq !== "function") {
        this.watermark = null;
        return;
      }
      try {
        const sessionId = this.host.getCurrentSessionId() ?? undefined;
        this.watermark = await daemon.latestSeq(sessionId);
      } catch {
        this.watermark = null;
      }
      return;
    }
    this.watermark = this.host.getEvents().stopSequenceValue;
  }

  /** Drop any captured watermark (used when the session is torn down). */
  reset(): void {
    this.watermark = null;
  }

  /** Whether the event is a logpoint hit (which must not surface as a stop) */
  private isLogpointHit(event: DebugEvent): boolean {
    if (event.type !== "breakpoint") return false;
    return this.host.isLogpointLocation(event.location);
  }

  async waitForStop(options?: WaitForStopOptions): Promise<DebugEvent | null> {
    if (!this.host.isConnected()) {
      throw commandError(ErrorCodes.ResourceNotFound, "No active debug session");
    }
    const opts = options ?? {};
    const watermark = this.watermark;
    this.watermark = null;
    if (this.host.getDaemon() !== null) {
      return this.waitForStopViaDaemon(opts, watermark);
    }
    return this.waitForStopLocal(opts, watermark);
  }

  /**
   * Wait for a stop through the daemon's event buffer.
   */
  private async waitForStopViaDaemon(
    options: WaitForStopOptions,
    watermark: number | null,
  ): Promise<DebugEvent | null> {
    const daemon = this.host.getDaemon();
    const events = this.host.getEvents();
    if (daemon === null) {
      return events.waitForStop(options);
    }
    const sessionId = this.host.getCurrentSessionId() ?? undefined;
    const timeout = options.timeoutMs ?? options.timeout ?? DEFAULT_STOP_WAIT_TIMEOUT_MS;
    const effectiveTimeout = timeout > 0 ? timeout : 24 * 60 * 60 * 1000;

    if (options.since === "all") {
      const result = (await daemon.awaitStop(
        effectiveTimeout,
        sessionId,
        undefined,
        "all",
        options.signal,
      )) as { seq: number; event: DebugEvent } | null;
      const event = result?.event ?? null;
      if (event !== null) {
        this.host.handleProtocolEvent(event);
      }
      return event;
    }

    // A captured watermark means a resume operation precedes this call and
    // the wait is relative to it. Without one, use strict call-time "new"
    // semantics so a bare waitForStop() never consumes the shared server
    // await cursor (which would let concurrent consumers steal events).
    const mode: "since" | "new" =
      options.since === "new" || watermark === null ? "new" : "since";
    let afterSeq = mode === "since" && watermark !== null ? watermark : undefined;
    const deadline = timeout > 0 ? Date.now() + timeout : Number.POSITIVE_INFINITY;

    for (;;) {
      const remaining = timeout > 0 ? deadline - Date.now() : effectiveTimeout;
      if (remaining <= 0) return null;
      const result = (await daemon.awaitStop(
        remaining,
        sessionId,
        afterSeq,
        mode,
        options.signal,
      )) as { seq: number; event: DebugEvent } | null;
      if (result === null) return null;
      if (options.ignoreLogpoints === true || !this.isLogpointHit(result.event)) {
        this.host.handleProtocolEvent(result.event);
        return result.event;
      }
      // Logpoint hit: keep waiting for the next real stop after it.
      afterSeq = result.seq;
    }
  }

  /**
   * Wait for a stop through the local event stream. The captured watermark
   * becomes the baseline so stops dispatched between the resume operation and
   * this call are still matched. Logpoint hits are filtered out: the wait
   * continues strictly after the hit's sequence number.
   */
  private async waitForStopLocal(
    options: WaitForStopOptions,
    watermark: number | null,
  ): Promise<DebugEvent | null> {
    const events = this.host.getEvents();
    if (options.since === "all") {
      return events.waitForStop({ since: "all" });
    }
    const strictNew = options.since === "new";
    const timeout = options.timeoutMs ?? options.timeout ?? DEFAULT_STOP_WAIT_TIMEOUT_MS;
    const deadline = timeout > 0 ? Date.now() + timeout : Number.POSITIVE_INFINITY;
    let remaining = timeout;
    let afterSeq: number | undefined =
      !strictNew && watermark !== null ? watermark : undefined;

    for (;;) {
      const result = await events.waitForStopWithSeq({
        timeout: remaining,
        since: "new",
        baseline: afterSeq,
        signal: options.signal,
      });
      if (result === null) return null;
      if (options.ignoreLogpoints === true || !this.isLogpointHit(result.event)) return result.event;
      afterSeq = result.seq;
      remaining = deadline - Date.now();
      if (remaining <= 0) return null;
    }
  }
}
