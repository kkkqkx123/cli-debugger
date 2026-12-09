/**
 * SDK perf events
 *
 * Subscription model for profile completion, watch points and alerts.
 */

import { EventEmitter } from "node:events";
import type { TimelinePoint } from "../../perf/diagnostics/diagnose.js";
import type { PerfTarget } from "../../perf/types/index.js";

/** Profile workflow completed */
export interface PerfProfileEvent {
  type: "profile";
  capability: string;
  target: PerfTarget;
  /** Collected result, when the workflow produced one */
  result?: unknown;
  /** Wall-clock duration of the workflow in milliseconds */
  durationMs?: number;
}

/** Watch alert triggered */
export interface PerfAlertEvent {
  type: "alert";
  expression: string;
  value: number;
  at: number;
}

/** Watch sampling point */
export interface PerfPointEvent {
  type: "point";
  point: TimelinePoint;
}

/** Perf failure */
export interface PerfErrorEvent {
  type: "error";
  message: string;
}

/** Type-safe perf event map */
export interface PerfEventMap {
  profile: (event: PerfProfileEvent) => void;
  alert: (event: PerfAlertEvent) => void;
  point: (event: PerfPointEvent) => void;
  error: (event: PerfErrorEvent) => void;
}

/**
 * Event emitter for SDK perf workflows.
 */
export class PerfEventEmitter extends EventEmitter {
  override on<K extends keyof PerfEventMap>(event: K, handler: PerfEventMap[K]): this;
  override on(event: string | symbol, handler: (...args: unknown[]) => void): this;
  override on(event: string | symbol, handler: (...args: unknown[]) => void): this {
    return super.on(event, handler);
  }

  override off<K extends keyof PerfEventMap>(event: K, handler: PerfEventMap[K]): this;
  override off(event: string | symbol, handler: (...args: unknown[]) => void): this;
  override off(event: string | symbol, handler: (...args: unknown[]) => void): this {
    return super.off(event, handler);
  }

  override once<K extends keyof PerfEventMap>(event: K, handler: PerfEventMap[K]): this;
  override once(event: string | symbol, handler: (...args: unknown[]) => void): this;
  override once(event: string | symbol, handler: (...args: unknown[]) => void): this {
    return super.once(event, handler);
  }

  /** Notify profile completion listeners */
  emitProfile(
    capability: string,
    target: PerfTarget,
    extra: { result?: unknown; durationMs?: number } = {},
  ): void {
    this.emit("profile", {
      type: "profile",
      capability,
      target,
      ...(extra.result === undefined ? {} : { result: extra.result }),
      ...(extra.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
    } satisfies PerfProfileEvent);
  }

  /** Notify alert listeners */
  emitAlert(expression: string, value: number, at: number): void {
    this.emit("alert", { type: "alert", expression, value, at } satisfies PerfAlertEvent);
  }

  /** Notify sampling point listeners */
  emitPoint(point: TimelinePoint): void {
    this.emit("point", { type: "point", point } satisfies PerfPointEvent);
  }

  /** Notify error listeners when at least one handler exists */
  emitError(message: string): void {
    if (this.listenerCount("error") > 0) {
      this.emit("error", { type: "error", message } satisfies PerfErrorEvent);
    }
  }
}
