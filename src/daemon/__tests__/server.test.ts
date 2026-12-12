/**
 * Tests for DaemonServer command dispatch, event buffering and IPC roundtrip
 */

import { describe, it, expect, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { DaemonServer } from "../server.js";
import { DaemonClient } from "../client.js";
import { DaemonCommands, PROTOCOL_VERSION } from "../protocol.js";
import { registerProtocol, clearRegistry } from "../../protocol/client.js";
import { PACKAGE_VERSION } from "../../version.js";
import type { DebugProtocol } from "../../protocol/base.js";
import type { DebugEvent, DebugEventType } from "../../types/debug.js";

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
  return { type: type as DebugEventType, threadId: "1", location: "main.ts:10", timestamp: new Date(), data };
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

describe("DaemonServer attach / state", () => {
  it("should reject attach when the daemon has no session", async () => {
    const { daemon } = await startFixture();
    await expect(daemon.request(DaemonCommands.attach, {})).rejects.toThrow(/no active session/i);
  });

  it("should reject attach for an unknown session id", async () => {
    const { daemon } = await startFixture();
    await expect(
      daemon.request(DaemonCommands.attach, { sessionId: "session_missing" }),
    ).rejects.toThrow(/not found/i);
  });

  it("should attach to an explicit session and return its metadata and config", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);

    const meta = (await daemon.request(DaemonCommands.attach, { sessionId })) as {
      sessionId: string;
      protocol: string;
      connected: boolean;
      host: string;
      port: number;
      config: { protocol: string };
    };
    expect(meta.sessionId).toBe(sessionId);
    expect(meta.protocol).toBe("mock");
    expect(meta.connected).toBe(true);
    expect(meta.host).toBe("127.0.0.1");
    expect(meta.port).toBe(5005);
    expect(meta.config.protocol).toBe("mock");
  });

  it("should attach to the daemon's current session when no id is given", async () => {
    const { daemon } = await startFixture();
    const first = await startSession(daemon);
    const second = await startSession(daemon);
    expect(second).not.toBe(first);

    const meta = (await daemon.request(DaemonCommands.attach, {})) as { sessionId: string };
    expect(meta.sessionId).toBe(second);

    const explicit = (await daemon.request(DaemonCommands.attach, { sessionId: first })) as {
      sessionId: string;
    };
    expect(explicit.sessionId).toBe(first);

    const back = (await daemon.request(DaemonCommands.attach, {})) as { sessionId: string };
    expect(back.sessionId).toBe(first);
  });

  it("should persist active thread and frame state across requests", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);

    const initial = (await daemon.request(DaemonCommands.state, {}, sessionId)) as {
      activeThreadId?: string;
      activeFrameIndex: number;
    };
    expect(initial.activeThreadId).toBeUndefined();
    expect(initial.activeFrameIndex).toBe(0);

    await daemon.request(
      DaemonCommands.state,
      { activeThreadId: "7", activeFrameIndex: 2 },
      sessionId,
    );

    const after = (await daemon.request(DaemonCommands.state, {}, sessionId)) as {
      activeThreadId?: string;
      activeFrameIndex: number;
    };
    expect(after.activeThreadId).toBe("7");
    expect(after.activeFrameIndex).toBe(2);
  });

  it("should reject state for an unknown session", async () => {
    const { daemon } = await startFixture();
    await expect(
      daemon.request(DaemonCommands.state, {}, "session_missing"),
    ).rejects.toThrow(/not found|no active session/i);
  });
});

describe("DaemonServer await cursor", () => {
  it("should consume stop events sequentially via the server-side await cursor", async () => {
    const { daemon, server } = await startFixture();
    const sessionId = await startSession(daemon);

    // Consumer A (fresh connection, cursor mode) consumes the first stop event
    lastMock?.enqueue(makeEvent("breakpoint", ["first"]));
    await vi_waitForEvents(daemon, sessionId, 1);
    const hitA = (await daemon.awaitStop(2000)) as { event: DebugEvent };
    expect(hitA.event.type).toBe("breakpoint");
    expect(hitA.event.data).toEqual(["first"]);

    // Consumer B (another fresh connection, simulating a new CLI process)
    // must NOT receive the already-consumed event and must wait instead.
    const clientB = await DaemonClient.connect(server.socketPath);
    clients.push(clientB);
    const t0 = Date.now();
    const miss = await clientB.awaitStop(300);
    expect(miss).toBeNull();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);

    // The next stop event goes to consumer B
    lastMock?.enqueue(makeEvent("exception"));
    await vi_waitForEvents(daemon, sessionId, 2);
    const hitB = (await clientB.awaitStop(2000)) as { event: DebugEvent };
    expect(hitB.event.type).toBe("exception");
  });

  it("should not re-deliver the same stop event for explicit-session awaits", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);
    lastMock?.enqueue(makeEvent("breakpoint"));
    await vi_waitForEvents(daemon, sessionId, 1);

    const first = await daemon.awaitStop(1000, sessionId);
    expect(first).not.toBeNull();

    // Client tracked the per-session watermark: nothing new → null
    const second = await daemon.awaitStop(150, sessionId);
    expect(second).toBeNull();
  });
});

describe("DaemonServer waitForEvent cursor", () => {
  it("should return already-buffered events without duplication", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);
    lastMock?.enqueue(makeEvent("output", ["one"]));
    lastMock?.enqueue(makeEvent("output", ["two"]));
    await vi_waitForEvents(daemon, sessionId, 2);

    const first = (await daemon.request(DaemonCommands.waitForEvent, { timeoutMs: 0 }, sessionId)) as DebugEvent | null;
    expect(first?.data).toEqual(["one"]);

    const second = (await daemon.request(DaemonCommands.waitForEvent, { timeoutMs: 0 }, sessionId)) as DebugEvent | null;
    expect(second?.data).toEqual(["two"]);

    const third = (await daemon.request(DaemonCommands.waitForEvent, { timeoutMs: 0 }, sessionId)) as DebugEvent | null;
    expect(third).toBeNull();
  });

  it("should wait for a new event when the cursor is fully consumed", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);

    const pending = daemon.request(DaemonCommands.waitForEvent, { timeoutMs: 2000 }, sessionId) as Promise<DebugEvent | null>;
    setTimeout(() => lastMock?.enqueue(makeEvent("output", ["fresh"])), 50);
    const event = await pending;
    expect(event?.data).toEqual(["fresh"]);

    // Consumed exactly once
    const again = (await daemon.request(DaemonCommands.waitForEvent, { timeoutMs: 0 }, sessionId)) as DebugEvent | null;
    expect(again).toBeNull();
  });
});

describe("DaemonServer concurrency hardening", () => {
  it("does not hand the same event to concurrent waitForEvent requests on one connection", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);
    lastMock?.enqueue(makeEvent("output", ["once"]));
    await vi_waitForEvents(daemon, sessionId, 1);

    const [a, b] = await Promise.all([
      daemon.request(DaemonCommands.waitForEvent, { timeoutMs: 300 }, sessionId) as Promise<DebugEvent | null>,
      daemon.request(DaemonCommands.waitForEvent, { timeoutMs: 300 }, sessionId) as Promise<DebugEvent | null>,
    ]);

    // The consume cursor is updated atomically per connection: exactly one
    // request observes the buffered event, the other times out with null.
    const delivered = [a, b].filter((event) => event !== null);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.data).toEqual(["once"]);
  });

  it("folds repeated logpointContinue calls after one resume", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);
    lastMock?.enqueue(makeEvent("breakpoint"));
    await vi_waitForEvents(daemon, sessionId, 1);

    const first = (await daemon.request(DaemonCommands.logpointContinue, { threadId: "1" }, sessionId)) as { continued: boolean };
    expect(first).toEqual({ continued: true });
    expect(lastMock?.calls["resume"]).toHaveLength(1);

    const second = (await daemon.request(DaemonCommands.logpointContinue, { threadId: "1" }, sessionId)) as { continued: boolean };
    expect(second).toEqual({ continued: false });
    expect(lastMock?.calls["resume"]).toHaveLength(1);

    // A real resume through invoke resets the paused state.
    await daemon.request(DaemonCommands.invoke, { method: "resume", args: [] }, sessionId);
    const third = (await daemon.request(DaemonCommands.logpointContinue, {}, sessionId)) as { continued: boolean };
    expect(third).toEqual({ continued: false });
    expect(lastMock?.calls["resume"]).toHaveLength(2);
  });

  it("rejects new sessions while the daemon is shutting down", async () => {
    const { server, daemon } = await startFixture();
    // stop() sets the flag synchronously and yields before draining, so the
    // request written right after is dispatched during shutdown.
    const stopping = server.stop().catch(() => {});
    await expect(
      daemon.request(DaemonCommands.debug, { config: MOCK_CONFIG }),
    ).rejects.toMatchObject({ code: "shutting_down" });
    await stopping;
  });

  it("does not hand the same output lines to concurrent output requests", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);
    lastMock?.enqueue(makeEvent("output", ["line-1"]));
    lastMock?.enqueue(makeEvent("output", ["line-2"]));
    await vi_waitForEvents(daemon, sessionId, 2);

    const [a, b] = await Promise.all([
      daemon.request(DaemonCommands.output, {}, sessionId) as Promise<{ lines: string[] }>,
      daemon.request(DaemonCommands.output, {}, sessionId) as Promise<{ lines: string[] }>,
    ]);
    // The output cursor is updated atomically per connection: lines are
    // delivered exactly once across concurrent drain requests.
    const all = [...a.lines, ...b.lines].sort();
    expect(all).toEqual(["line-1", "line-2"]);
  });

  it("returns continued=false when no stop event was buffered yet", async () => {
    const { daemon } = await startFixture();
    const sessionId = await startSession(daemon);

    const result = (await daemon.request(
      DaemonCommands.logpointContinue,
      {},
      sessionId,
    )) as { continued: boolean };
    expect(result).toEqual({ continued: false });
    expect(lastMock?.calls["resume"]).toBeUndefined();
  });

  it("rejects logpointContinue for an unknown session", async () => {
    const { daemon } = await startFixture();
    await expect(
      daemon.request(DaemonCommands.logpointContinue, {}, "no-such-session"),
    ).rejects.toMatchObject({ code: "session_not_found" });
  });

  it("exposes packageVersion and protocolVersion on status (machine contract)", async () => {
    const { daemon } = await startFixture();
    const status = (await daemon.request(DaemonCommands.status, {})) as {
      packageVersion?: string;
      protocolVersion?: number;
    };
    expect(status.packageVersion).toBe(PACKAGE_VERSION);
    expect(status.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it("exposes packageVersion and protocolVersion on hello (machine contract)", async () => {
    const { daemon } = await startFixture();
    const hello = (await daemon.request(DaemonCommands.hello, {
      protocolVersion: PROTOCOL_VERSION,
    })) as { packageVersion?: string; protocolVersion?: number };
    expect(hello.packageVersion).toBe(PACKAGE_VERSION);
    expect(hello.protocolVersion).toBe(PROTOCOL_VERSION);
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
