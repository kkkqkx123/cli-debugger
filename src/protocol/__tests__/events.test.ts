/**
 * Unit tests for the shared EventChannel event pump
 * (src/protocol/events.ts)
 */

import { describe, expect, it } from "vitest";
import { EventChannel } from "../events.js";
import type { DebugEvent } from "../../types/debug.js";

function makeEvent(type: DebugEvent["type"], location = "loc"): DebugEvent {
  return {
    type,
    threadId: "1",
    location,
    timestamp: new Date(),
  };
}

const connected = (): boolean => true;
const disconnected = (): boolean => false;

describe("EventChannel enqueue/waitForEvent", () => {
  it("returns a queued event immediately", async () => {
    const channel = new EventChannel();
    channel.enqueue(makeEvent("breakpoint"));
    const event = await channel.waitForEvent(200, connected);
    expect(event?.type).toBe("breakpoint");
    expect(channel.drain()).toHaveLength(0);
  });

  it("sleeps until an event arrives instead of busy-polling", async () => {
    const channel = new EventChannel();
    const pending = channel.waitForEvent(1000, connected);
    setTimeout(() => channel.enqueue(makeEvent("step")), 30);
    const event = await pending;
    expect(event?.type).toBe("step");
  });

  it("returns null on timeout", async () => {
    const channel = new EventChannel();
    expect(await channel.waitForEvent(80, connected)).toBeNull();
  });

  it("returns null immediately when disconnected", async () => {
    const channel = new EventChannel();
    expect(await channel.waitForEvent(1000, disconnected)).toBeNull();
  });

  it("wakes a pending waiter when the channel is reset", async () => {
    const channel = new EventChannel();
    const pending = channel.waitForEvent(2000, connected);
    setTimeout(() => channel.reset(), 30);
    expect(await pending).toBeNull();
    expect(channel.drain()).toHaveLength(0);
  });

  it("drops the oldest event once the queue is full", () => {
    const channel = new EventChannel(2);
    channel.enqueue(makeEvent("breakpoint", "a"));
    channel.enqueue(makeEvent("breakpoint", "b"));
    channel.enqueue(makeEvent("breakpoint", "c"));
    const drained = channel.drain();
    expect(drained.map((e) => e.location)).toEqual(["b", "c"]);
  });
});

describe("EventChannel push consumer", () => {
  it("delivers events to the consumer without queueing them", () => {
    const channel = new EventChannel();
    const seen: DebugEvent[] = [];
    channel.setEventHandler((event) => seen.push(event));
    channel.enqueue(makeEvent("breakpoint"));
    expect(seen).toHaveLength(1);
    expect(channel.drain()).toHaveLength(0);
    channel.setEventHandler(null);
    channel.enqueue(makeEvent("step"));
    expect(channel.drain()).toHaveLength(1);
  });

  it("swallows consumer errors and keeps the pipeline alive", () => {
    const channel = new EventChannel();
    channel.setEventHandler(() => {
      throw new Error("consumer boom");
    });
    expect(() => channel.enqueue(makeEvent("breakpoint"))).not.toThrow();
    expect(channel.drain()).toHaveLength(0);
  });
});

describe("EventChannel waitForStopEvent", () => {
  it("skips non-stop events while preserving their order", async () => {
    const channel = new EventChannel();
    channel.enqueue(makeEvent("output", "noise-1"));
    channel.enqueue(makeEvent("breakpoint", "stop"));
    channel.enqueue(makeEvent("output", "noise-2"));
    const stop = await channel.waitForStopEvent(1000, connected);
    expect(stop?.type).toBe("breakpoint");
    const drained = channel.drain();
    expect(drained.map((e) => e.location)).toEqual(["noise-1", "noise-2"]);
  });

  it("does not wake waiters with its own replay of skipped events", async () => {
    const channel = new EventChannel();
    // Only output events: waitForStopEvent must not spin forever on the
    // re-queued skipped events and must return null on timeout.
    channel.enqueue(makeEvent("output"));
    const stop = await channel.waitForStopEvent(80, connected);
    expect(stop).toBeNull();
    expect(channel.drain()).toHaveLength(1);
  });

  it("returns null immediately when disconnected and re-queues skipped events", async () => {
    const channel = new EventChannel();
    channel.enqueue(makeEvent("output", "kept"));
    const stop = await channel.waitForStopEvent(1000, disconnected);
    expect(stop).toBeNull();
    expect(channel.drain().map((e) => e.location)).toEqual(["kept"]);
  });
});
