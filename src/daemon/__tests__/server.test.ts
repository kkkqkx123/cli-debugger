/**
 * Tests for DaemonServer command dispatch, event buffering and IPC roundtrip
 */

import { describe, it, expect, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { DaemonServer } from "../server.js";
import { DaemonClient } from "../client.js";
import { DaemonCommands } from "../protocol.js";
import { registerProtocol, clearRegistry } from "../../protocol/client.js";
import type { DebugProtocol } from "../../protocol/base.js";
import type { DebugEvent } from "../../types/debug.js";

// ─── Mock protocol client ────────────────────────────────────────────────────

interface MockClient extends DebugProtocol {
  enqueue: (e: DebugEvent) => void;
  calls: Record<string, unknown[][]>;
}

function createMockClient(): MockClient {
  const queue: DebugEvent[] = [];
  const calls: Record<string, unknown[][]> = {};
  const record = (name: string) => (...args: unknown[]) => {
    (calls[name] ??= []).push(args);
  };
  return {
    calls,
    connect: async (...a: unknown[]) => record("connect")(...a),
    close: async (...a: unknown[]) => record("close")(...a),
    isConnected: () => true,
    protocolName: () => "mock",
    supportedLanguages: () => ["mock"],
    version: async () => ({ protocolVersion: "1.0", runtimeName: "mock", runtimeVersion: "1" }),
    capabilities: async () => ({}),
    threads: async () => [
      {
        id: "1",
        name: "main",
        state: "suspended",
        status: "suspended",
        isSuspended: true,
        isDaemon: false,
        priority: 5,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ],
    stack: async () => [{ id: "0", location: "main.ts:10", method: "main", line: 10, isNative: false }],
    threadState: async () => "suspended",
    suspend: async (...a: unknown[]) => record("suspend")(...a),
    resume: async (...a: unknown[]) => record("resume")(...a),
    stepInto: async (...a: unknown[]) => record("stepInto")(...a),
    stepOver: async (...a: unknown[]) => record("stepOver")(...a),
    stepOut: async (...a: unknown[]) => record("stepOut")(...a),
    setBreakpoint: async (location: string) => {
      record("setBreakpoint")(location);
      return "bp_1";
    },
    removeBreakpoint: async (...a: unknown[]) => record("removeBreakpoint")(...a),
    clearBreakpoints: async () => record("clearBreakpoints")(),
    breakpoints: async () => [{ id: "bp_1", location: "main.ts:10", enabled: true, hitCount: 0 }],
    locals: async () => [{ name: "x", type: "int", value: 1, isPrimitive: true, isNull: false }],
    fields: async () => [],
    setField: async () => record("setField")(),
    eval: async (expression: string) => {
      record("eval")(expression);
      return { value: String(expression).toUpperCase(), error: null };
    },
    waitForEvent: async (timeout?: number) => {
      record("waitForEvent")(timeout);
      if (queue.length > 0) return queue.shift() as DebugEvent;
      await new Promise((r) => setTimeout(r, Math.min(timeout ?? 200, 200)));
      return null;
    },
    enqueue: (e: DebugEvent) => queue.push(e),
  } as unknown as MockClient;
}

let lastMock: MockClient | undefined;
registerProtocol("mock", () => {
  lastMock = createMockClient();
  return lastMock;
});

// ─── Fixture ─────────────────────────────────────────────────────────────────

const servers: DaemonServer[] = [];
const clients: DaemonClient[] = [];
let counter = 0;

async function startFixture(): Promise<{ server: DaemonServer; daemon: DaemonClient }> {
  counter++;
  const socketPath = path.join(os.tmpdir(), `cli-debugger-server-test-${process.pid}-${counter}`);
  const server = new DaemonServer({ socketPath, pollIntervalMs: 30 });
  await server.start();
  servers.push(server);
  const daemon = await DaemonClient.connect(server.socketPath);
  clients.push(daemon);
  return { server, daemon };
}

const MOCK_CONFIG = { protocol: "mock", host: "127.0.0.1", port: 5005, timeout: 30000 };

async function startSession(daemon: DaemonClient): Promise<string> {
  const result = (await daemon.request(DaemonCommands.debug, { config: MOCK_CONFIG })) as {
    sessionId: string;
  };
  return result.sessionId;
}

function makeEvent(type: string, data?: unknown): DebugEvent {
  return { type, threadId: "1", location: "main.ts:10", timestamp: new Date(), data };
}

afterAll(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop().catch(() => {});
  clearRegistry();
});

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("DaemonServer", () => {
  it("should answer ping with pong", async () => {
    const { daemon } = await startFixture();
    const result = (await daemon.request(DaemonCommands.ping)) as { pong: boolean };
    expect(result.pong).toBe(true);
  });

  it("should create a session via debug and report it via sessions", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);
    expect(sessionId).toMatch(/^session_/);

    const sessions = (await daemon.request(DaemonCommands.sessions)) as Array<{ id: string }>;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.id).toBe(sessionId);
  });

  it("should forward whitelisted invoke calls to the session client", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);

    const threads = (await daemon.request(DaemonCommands.invoke, { method: "threads", args: [] }, sessionId)) as Array<{ id: string }>;
    expect(threads).toHaveLength(1);
    expect(threads[0]!.id).toBe("1");

    await daemon.request(DaemonCommands.invoke, { method: "resume", args: ["1"] }, sessionId);
    expect(lastMock?.calls["resume"]).toEqual([["1"]]);

    await daemon.request(DaemonCommands.invoke, { method: "setBreakpoint", args: ["main.ts:10"] }, sessionId);
    expect(lastMock?.calls["setBreakpoint"]).toEqual([["main.ts:10"]]);
  });

  it("should reject non-whitelisted invoke methods", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);

    await expect(
      daemon.request(DaemonCommands.invoke, { method: "close", args: [] }, sessionId),
    ).rejects.toThrow();
    await expect(
      daemon.request(DaemonCommands.invoke, { method: "waitForEvent", args: [] }, sessionId),
    ).rejects.toThrow();
    await expect(
      daemon.request(DaemonCommands.invoke, { method: "__proto__", args: [] }, sessionId),
    ).rejects.toThrow();
  });

  it("should buffer polled events and return them via events command", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);
    lastMock?.enqueue(makeEvent("output", ["hello from mock"]));

    await vi_waitForEvents(daemon, sessionId, 1);
    const events = (await daemon.request(DaemonCommands.events, { since: 0 }, sessionId)) as Array<{
      seq: number;
      event: DebugEvent;
    }>;
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0]!.event.type).toBe("output");
    expect(events[0]!.seq).toBeGreaterThan(0);
  });

  it("should revive Date fields in returned events", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);
    lastMock?.enqueue(makeEvent("output", ["tick"]));

    await vi_waitForEvents(daemon, sessionId, 1);
    const events = (await daemon.request(DaemonCommands.events, { since: 0 }, sessionId)) as Array<{
      event: DebugEvent;
    }>;
    expect(events[0]!.event.timestamp).toBeInstanceOf(Date);
  });

  it("should resolve await when a stop event is polled", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);

    const pending = daemon.awaitStop(2000, sessionId);
    setTimeout(() => lastMock?.enqueue(makeEvent("breakpoint")), 50);
    const hit = (await pending) as { event: DebugEvent };
    expect(hit.event.type).toBe("breakpoint");
  });

  it("should drain output with cursor semantics", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);
    lastMock?.enqueue(makeEvent("output", ["line1", "line2"]));

    await vi_waitForEvents(daemon, sessionId, 1);
    const first = (await daemon.request(DaemonCommands.output, {}, sessionId)) as {
      lines: string[];
    };
    expect(first.lines).toEqual(["line1", "line2"]);

    const second = (await daemon.request(DaemonCommands.output, {}, sessionId)) as {
      lines: string[];
    };
    expect(second.lines).toEqual([]);

    lastMock?.enqueue(makeEvent("output", ["line3"]));
    await vi_waitForEvents(daemon, sessionId, 2);
    const third = (await daemon.request(DaemonCommands.output, {}, sessionId)) as {
      lines: string[];
    };
    expect(third.lines).toEqual(["line3"]);
  });

  it("should stop a session and reject subsequent calls", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);
    await daemon.request(DaemonCommands.stop, {}, sessionId);

    const sessions = (await daemon.request(DaemonCommands.sessions)) as Array<{ id: string }>;
    expect(sessions).toHaveLength(0);
    await expect(
      daemon.request(DaemonCommands.invoke, { method: "threads", args: [] }, sessionId),
    ).rejects.toThrow(/not found/i);
  });

  it("should reject unknown commands", async () => {
    const { daemon } = await startFixture();
    await expect(daemon.request("no-such-command")).rejects.toThrow(/unknown command/i);
  });

  it("should reject debug for unregistered protocols", async () => {
    const { daemon } = await startFixture();
    await expect(
      daemon.request(DaemonCommands.debug, { config: { protocol: "nope" } }),
    ).rejects.toThrow(/not registered/);
  });
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function vi_waitForEvents(daemon: DaemonClient, sessionId: string, count: number, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  for (;;) {
    const events = (await daemon.request(DaemonCommands.events, { since: 0 }, sessionId)) as unknown[];
    if (events.length >= count) return;
    if (Date.now() - start > timeoutMs) throw new Error(`vi_waitForEvents timeout (want ${count})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
