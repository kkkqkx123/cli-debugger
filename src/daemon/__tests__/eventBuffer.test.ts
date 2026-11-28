/**
 * Tests for EventBuffer (bounded, sequence-numbered event buffer)
 */

import { describe, it, expect } from "vitest";
import { EventBuffer, STOP_EVENT_TYPES } from "../eventBuffer.js";
import type { DebugEvent } from "../../types/debug.js";

function makeEvent(overrides: Partial<DebugEvent> = {}): DebugEvent {
  return {
    type: "output",
    threadId: "1",
    location: "test.ts:42",
    timestamp: new Date(),
    ...overrides,
  };
}

describe("EventBuffer", () => {
  describe("push / since / latest", () => {
    it("should assign monotonically increasing sequence numbers", () => {
      const buf = new EventBuffer();
      const a = buf.push(makeEvent({ type: "output" }));
      const b = buf.push(makeEvent({ type: "breakpoint" }));
      expect(a.seq).toBe(1);
      expect(b.seq).toBe(2);
    });

    it("should return events after a given sequence", () => {
      const buf = new EventBuffer();
      buf.push(makeEvent());
      buf.push(makeEvent());
      buf.push(makeEvent());
      const after = buf.since(1);
      expect(after.map((e) => e.seq)).toEqual([2, 3]);
    });

    it("should return all events when since(0)", () => {
      const buf = new EventBuffer();
      buf.push(makeEvent());
      buf.push(makeEvent());
      expect(buf.since(0)).toHaveLength(2);
    });

    it("should return latest event", () => {
      const buf = new EventBuffer();
      expect(buf.latest()).toBeUndefined();
      buf.push(makeEvent({ type: "output" }));
      buf.push(makeEvent({ type: "breakpoint" }));
      expect(buf.latest()?.event.type).toBe("breakpoint");
    });

    it("should report size", () => {
      const buf = new EventBuffer();
      expect(buf.size()).toBe(0);
      buf.push(makeEvent());
      expect(buf.size()).toBe(1);
    });
  });

  describe("capacity eviction", () => {
    it("should evict oldest events beyond capacity", () => {
      const buf = new EventBuffer(3);
      for (let i = 0; i < 5; i++) {
        buf.push(makeEvent({ type: "output" }));
      }
      expect(buf.size()).toBe(3);
      const all = buf.since(0);
      expect(all.map((e) => e.seq)).toEqual([3, 4, 5]);
    });

    it("should keep sequence numbers monotonic after eviction", () => {
      const buf = new EventBuffer(2);
      buf.push(makeEvent());
      buf.push(makeEvent());
      const evicted = buf.push(makeEvent());
      expect(evicted.seq).toBe(3);
      expect(buf.since(2)).toHaveLength(1);
    });
  });

  describe("clear", () => {
    it("should remove all buffered events but keep sequence monotonic", () => {
      const buf = new EventBuffer();
      buf.push(makeEvent());
      buf.clear();
      expect(buf.size()).toBe(0);
      const next = buf.push(makeEvent());
      expect(next.seq).toBe(2);
    });
  });

  describe("waitForStop", () => {
    it("should resolve immediately when a stop event already exists after seq", async () => {
      const buf = new EventBuffer();
      buf.push(makeEvent({ type: "output" }));
      buf.push(makeEvent({ type: "breakpoint" }));
      const hit = await buf.waitForStop(1, 50);
      expect(hit).not.toBeNull();
      expect(hit?.event.type).toBe("breakpoint");
    });

    it("should resolve when a stop event arrives while waiting", async () => {
      const buf = new EventBuffer();
      const pending = buf.waitForStop(0, 1000);
      setTimeout(() => buf.push(makeEvent({ type: "breakpoint" })), 20);
      const hit = await pending;
      expect(hit?.event.type).toBe("breakpoint");
    });

    it("should return null on timeout with no stop event", async () => {
      const buf = new EventBuffer();
      buf.push(makeEvent({ type: "output" }));
      const hit = await buf.waitForStop(0, 60);
      expect(hit).toBeNull();
    });

    it("should not match non-stop events", async () => {
      const buf = new EventBuffer();
      buf.push(makeEvent({ type: "thread" }));
      const hit = await buf.waitForStop(0, 40);
      expect(hit).toBeNull();
    });
  });

  describe("waitForAny", () => {
    it("should resolve with the next event pushed", async () => {
      const buf = new EventBuffer();
      const pending = buf.waitForAny(1000);
      setTimeout(() => buf.push(makeEvent({ type: "output" })), 20);
      const got = await pending;
      expect(got?.event.type).toBe("output");
    });

    it("should return null on timeout", async () => {
      const buf = new EventBuffer();
      expect(await buf.waitForAny(40)).toBeNull();
    });

    it("should deliver each pushed event to exactly one waiter (single consumer)", async () => {
      const buf = new EventBuffer();
      const w1 = buf.waitForAny(1000);
      const w2 = buf.waitForAny(1000);
      buf.push(makeEvent({ type: "output" }));
      buf.push(makeEvent({ type: "thread" }));
      const r1 = await w1;
      const r2 = await w2;
      expect(r1?.event.type).toBe("output");
      expect(r2?.event.type).toBe("thread");
    });
  });

  describe("STOP_EVENT_TYPES", () => {
    it("should include breakpoint and exception", () => {
      expect(STOP_EVENT_TYPES).toContain("breakpoint");
      expect(STOP_EVENT_TYPES).toContain("exception");
    });
  });
});
