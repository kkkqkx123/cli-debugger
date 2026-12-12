/**
 * DebuggerEventEmitter stop-wait tests
 *
 * Covers the waitForStopWithSeq fast paths (since:"all", baseline replay),
 * AbortSignal handling and the waitForStop wrapper including its null
 * timeout result.
 */

import { describe, it, expect, vi } from "vitest";
import { DebuggerEventEmitter } from "../events.js";
import type { DebugEvent } from "../../types/debug.js";

function stopEvent(overrides: Partial<DebugEvent> = {}): DebugEvent {
  return {
    type: "breakpoint",
    threadId: "thread-1",
    location: "App.java:42",
    timestamp: new Date(),
    ...overrides,
  };
}

describe("DebuggerEventEmitter waitForStop", () => {
  it("publishes stop events and tracks the sequence watermark", () => {
    const emitter = new DebuggerEventEmitter();
    expect(emitter.stopSequenceValue).toBe(0);
    expect(emitter.lastStopEvent).toBeNull();

    emitter.publish(stopEvent());
    expect(emitter.stopSequenceValue).toBe(1);
    expect(emitter.lastStopEvent?.type).toBe("breakpoint");
    expect(emitter.lastStopEvent?.threadId).toBe("thread-1");

    emitter.publish(stopEvent({ threadId: "thread-2" }));
    expect(emitter.stopSequenceValue).toBe(2);
    expect(emitter.lastStopEvent?.threadId).toBe("thread-2");
  });

  it("returns the buffered stop immediately with since:'all'", async () => {
    const emitter = new DebuggerEventEmitter();
    emitter.publish(stopEvent({ threadId: "thread-9" }));
    const result = await emitter.waitForStopWithSeq({ since: "all", timeoutMs: 100 });
    expect(result?.event.threadId).toBe("thread-9");
    expect(result?.seq).toBe(1);
    const viaWrapper = await emitter.waitForStop({ since: "all" });
    expect(viaWrapper?.threadId).toBe("thread-9");
  });

  it("replays a stop above the caller's baseline immediately", async () => {
    const emitter = new DebuggerEventEmitter();
    emitter.publish(stopEvent({ threadId: "thread-1" }));
    emitter.publish(stopEvent({ threadId: "thread-2" }));
    // baseline 0 < lastStopSeq 2 → immediate replay of the latest event
    const result = await emitter.waitForStopWithSeq({ baseline: 0, timeoutMs: 100 });
    expect(result?.event.threadId).toBe("thread-2");
    expect(result?.seq).toBe(2);
  });

  it("resolves null on timeout when no stop arrives", async () => {
    const emitter = new DebuggerEventEmitter();
    const event = await emitter.waitForStop({ timeoutMs: 40 });
    expect(event).toBeNull();
  });

  it("resolves null immediately when the signal is already aborted", async () => {
    const emitter = new DebuggerEventEmitter();
    const controller = new AbortController();
    controller.abort();
    const result = await emitter.waitForStopWithSeq({ signal: controller.signal, timeoutMs: 5000 });
    expect(result).toBeNull();
  });

  it("resolves null when the signal aborts mid-wait", async () => {
    const emitter = new DebuggerEventEmitter();
    const controller = new AbortController();
    const pending = emitter.waitForStopWithSeq({ signal: controller.signal, timeoutMs: 5000 });
    setTimeout(() => controller.abort(), 20);
    const result = await pending;
    expect(result).toBeNull();
  });

  it("dispatches published events to typed handlers", () => {
    const emitter = new DebuggerEventEmitter();
    const seen: DebugEvent[] = [];
    emitter.on("breakpoint", (event) => seen.push(event as DebugEvent));
    emitter.publish(stopEvent());
    expect(seen).toHaveLength(1);
    emitter.stopPolling();
    expect(emitter.isPolling()).toBe(false);
  });

  it("notifies the lifecycle handler for every dispatched event", () => {
    const emitter = new DebuggerEventEmitter();
    const lifecycle = vi.fn();
    emitter.setLifecycleHandler(lifecycle);
    emitter.publish(stopEvent());
    expect(lifecycle).toHaveBeenCalledTimes(1);
    emitter.setLifecycleHandler(undefined);
    emitter.publish(stopEvent());
    expect(lifecycle).toHaveBeenCalledTimes(1);
  });
});
