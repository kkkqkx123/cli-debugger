/**
 * Tests for DAP event mapping used by the daemon event stream
 */

import { describe, it, expect } from "vitest";
import { DebugPyClient } from "../../py-debug/client.js";
import type { DebugEvent } from "../../../types/debug.js";

interface DapInternals {
  handleStoppedEvent: (event: { event: string; body?: unknown }) => void;
  handleTerminatedEvent: () => void;
  handleOutputEvent: (event: { event: string; body?: unknown }) => void;
  drainEvents: () => DebugEvent[];
}

function createClient(): DapInternals {
  const client = new DebugPyClient({
    protocol: "py-debug",
    host: "127.0.0.1",
    port: 1,
    timeout: 1000,
  });
  return client as unknown as DapInternals;
}

function drain(client: DapInternals, event: { event: string; body?: unknown }): DebugEvent {
  const internals = client as unknown as DapInternals;
  internals.handleStoppedEvent(event);
  const events = internals.drainEvents();
  expect(events).toHaveLength(1);
  return events[0]!;
}

describe("DAP event mapping", () => {
  it("maps stopped reasons to distinct event types", () => {
    expect(drain(createClient(), { event: "stopped", body: { reason: "breakpoint", threadId: 1 } }).type).toBe("breakpoint");
    expect(drain(createClient(), { event: "stopped", body: { reason: "step", threadId: 1 } }).type).toBe("step");
    expect(drain(createClient(), { event: "stopped", body: { reason: "pause", threadId: 1 } }).type).toBe("pause");
    expect(drain(createClient(), { event: "stopped", body: { reason: "exception", threadId: 1 } }).type).toBe("exception");
    expect(drain(createClient(), { event: "stopped", body: { reason: "entry", threadId: 1 } }).type).toBe("breakpoint");
    expect(drain(createClient(), { event: "stopped", body: { reason: "unknown", threadId: 1 } }).type).toBe("stopped");
  });

  it("enqueues a terminated event", () => {
    const client = createClient();
    client.handleTerminatedEvent();
    const events = client.drainEvents();
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("terminated");
  });

  it("stores output as string arrays", () => {
    const client = createClient();
    client.handleOutputEvent({ event: "output", body: { output: "hello\n", category: "stdout" } });
    const events = client.drainEvents();
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("output");
    expect(events[0]!.data).toEqual(["hello\n"]);
  });
});