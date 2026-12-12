/**
 * Tests for daemon event cursor isolation, poll hardening and output handling
 */

import { describe, it, expect, afterEach, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { DaemonServer } from "../server.js";
import { DaemonClient, DaemonError } from "../client.js";
import { DaemonCommands } from "../protocol.js";
import { EventBuffer } from "../eventBuffer.js";
import { registerProtocol } from "../../protocol/client.js";
import type { DebugProtocol } from "../../protocol/base.js";
import type { DebugEvent, DebugEventType } from "../../types/debug.js";

interface MockClient extends DebugProtocol {
  enqueue: (event: DebugEvent) => void;
  setConnected: (connected: boolean) => void;
  setFailure: (error: Error | null) => void;
  setLargeThreads: (size: number) => void;
}

let queue: DebugEvent[] = [];
let activeMock: MockClient | null = null;
let connected = true;
let failure: Error | null = null;
let largeThreads = 0;

function createMock(): MockClient {
  const mock = {
    connect: async () => {},
    close: async () => {},
    isConnected: () => connected,
    protocolName: () => "dap",
    supportedLanguages: () => ["mock"],
    version: async () => ({ protocolVersion: "1", runtimeName: "mock", runtimeVersion: "1" }),
    capabilities: async () => ({}),
    threads: async () => {
      if (largeThreads > 0) {
        return [
          {
            id: "1",
            name: "x".repeat(largeThreads),
            state: "stopped",
            status: "stopped",
            isSuspended: true,
            isDaemon: false,
            priority: 1,
            createdAt: new Date(),
          },
        ];
      }
      return [];
    },
    stack: async () => [],
    threadState: async () => "stopped",
    suspend: async () => {},
    resume: async () => {},
    stepInto: async () => {},
    stepOver: async () => {},
    stepOut: async () => {},
    setBreakpoint: async () => "bp",
    removeBreakpoint: async () => {},
    clearBreakpoints: async () => {},
    breakpoints: async () => [],
    locals: async () => [],
    fields: async () => [],
    setField: async () => {},
    waitForEvent: async (timeout = 30) => {
      if (failure) throw failure;
      if (queue.length > 0) return queue.shift() as DebugEvent;
      await new Promise((resolve) => setTimeout(resolve, Math.min(timeout, 30)));
      return null;
    },
    drainEvents: () => [] as DebugEvent[],
  };
  const result = {
    ...mock,
    enqueue: (event: DebugEvent) => queue.push(event),
    setConnected: (value: boolean) => {
      connected = value;
    },
    setFailure: (error: Error | null) => {
      failure = error;
    },
    setLargeThreads: (size: number) => {
      largeThreads = size;
    },
  } as unknown as MockClient;
  activeMock = result;
  return result;
}

registerProtocol("probe", createMock);

const servers: DaemonServer[] = [];
const clients: DaemonClient[] = [];
let counter = 0;
let currentProtocol = 0;

function resetMock(): void {
  queue = [];
  connected = true;
  failure = null;
  largeThreads = 0;
}

async function startFixture(capacity = 1000): Promise<{
  server: DaemonServer;
  daemon: DaemonClient;
  sessionId: string;
}> {
  counter++;
  resetMock();
  const protocolName = `probe-${++currentProtocol}`;
  registerProtocol(protocolName, createMock);
  const socketPath = path.join(
    os.tmpdir(),
    `cli-debugger-remediation-${process.pid}-${counter}`,
  );
  const server = new DaemonServer({ socketPath, pollIntervalMs: 15, eventBufferCapacity: capacity });
  await server.start();
  servers.push(server);
  const daemon = await DaemonClient.connect(server.socketPath);
  clients.push(daemon);
  const session = (await daemon.request(DaemonCommands.debug, {
    config: { protocol: protocolName, host: "127.0.0.1", port: 1, timeout: 1000 },
  })) as { sessionId: string };
  return { server, daemon, sessionId: session.sessionId };
}

function makeEvent(type: string, data?: unknown): DebugEvent {
  return { type: type as DebugEventType, threadId: "1", location: "main.ts:1", timestamp: new Date(), data };
}

async function waitForEvents(
  daemon: DaemonClient,
  sessionId: string,
  count: number,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    const events = (await daemon.request(DaemonCommands.events, { since: 0 }, sessionId)) as unknown[];
    if (events.length >= count) return;
    if (Date.now() - start > timeoutMs) throw new Error("event wait timeout");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const server of servers.splice(0)) await server.stop().catch(() => {});
  resetMock();
});

afterAll(() => {
  resetMock();
});

describe("daemon poll hardening", () => {
  it("does not starve the event loop when waitForEvent throws immediately", async () => {
    const { server, daemon } = await startFixture();
    activeMock?.setFailure(new Error("connection closed"));
    await new Promise((resolve) => setTimeout(resolve, 120));

    const status = (await daemon.request(
      DaemonCommands.status,
      {},
      undefined,
      1000,
    )) as { pid: number; pollErrors?: Record<string, number> };
    expect(status.pid).toBeGreaterThan(0);
    const errors = Object.values(status.pollErrors ?? {});
    expect(errors.some((value) => value > 0)).toBe(true);
    expect(server.socketPath).toBeTruthy();
  });

  it("does not call waitForEvent for a disconnected session", async () => {
    const { daemon, sessionId } = await startFixture();
    activeMock?.setConnected(false);
    await new Promise((resolve) => setTimeout(resolve, 80));

    const status = (await daemon.request(
      DaemonCommands.status,
      {},
      undefined,
      1000,
    )) as { pollErrors?: Record<string, number> };
    expect(status.pollErrors?.[sessionId] ?? 0).toBe(0);
  });
});

describe("daemon consumer cursors", () => {
  it("gives each connection its own waitForEvent cursor", async () => {
    const { server, daemon, sessionId } = await startFixture();
    const other = await DaemonClient.connect(server.socketPath);
    clients.push(other);

    activeMock?.enqueue(makeEvent("output", ["one"]));
    activeMock?.enqueue(makeEvent("output", ["two"]));
    await waitForEvents(daemon, sessionId, 2);

    const a1 = (await daemon.request(
      DaemonCommands.waitForEvent,
      { timeoutMs: 0 },
      sessionId,
    )) as DebugEvent | null;
    const b1 = (await other.request(
      DaemonCommands.waitForEvent,
      { timeoutMs: 0 },
      sessionId,
    )) as DebugEvent | null;
    expect(a1?.data).toEqual(["one"]);
    expect(b1?.data).toEqual(["one"]);

    const a2 = (await daemon.request(
      DaemonCommands.waitForEvent,
      { timeoutMs: 0 },
      sessionId,
    )) as DebugEvent | null;
    const b2 = (await other.request(
      DaemonCommands.waitForEvent,
      { timeoutMs: 0 },
      sessionId,
    )) as DebugEvent | null;
    expect(a2?.data).toEqual(["two"]);
    expect(b2?.data).toEqual(["two"]);
  });

  it("does not hide intermediate events from other consumers on await", async () => {
    const { server, daemon, sessionId } = await startFixture();
    const other = await DaemonClient.connect(server.socketPath);
    clients.push(other);

    activeMock?.enqueue(makeEvent("thread", ["started"]));
    activeMock?.enqueue(makeEvent("breakpoint"));
    await waitForEvents(daemon, sessionId, 2);

    const hit = (await daemon.request(
      DaemonCommands.await,
      { timeoutMs: 500, mode: "since" },
      sessionId,
    )) as { seq: number; event: DebugEvent } | null;
    expect(hit?.event.type).toBe("breakpoint");

    const next = (await other.request(
      DaemonCommands.waitForEvent,
      { timeoutMs: 0 },
      sessionId,
    )) as DebugEvent | null;
    expect(next?.type).toBe("thread");
  });

  it("serializes concurrent awaits so the same stop is not broadcast twice", async () => {
    const { server, daemon, sessionId } = await startFixture();
    const other = await DaemonClient.connect(server.socketPath);
    clients.push(other);

    const first = daemon.request(
      DaemonCommands.await,
      { timeoutMs: 400, mode: "since" },
      sessionId,
    );
    const second = other.request(
      DaemonCommands.await,
      { timeoutMs: 400, mode: "since" },
      sessionId,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    activeMock?.enqueue(makeEvent("breakpoint"));

    const results = (await Promise.all([first, second])) as Array<
      { seq: number } | null
    >;
    const hits = results.filter((value): value is { seq: number } => value !== null);
    expect(hits).toHaveLength(1);
  });

  it("resolves await for terminated events", async () => {
    const { daemon, sessionId } = await startFixture();
    activeMock?.enqueue(makeEvent("terminated"));
    await waitForEvents(daemon, sessionId, 1);

    const hit = (await daemon.awaitStop(1000, sessionId)) as { event: DebugEvent } | null;
    expect(hit?.event.type).toBe("terminated");
  });

  it("consumes historical stops sequentially in all mode", async () => {
    const { daemon, sessionId } = await startFixture();
    activeMock?.enqueue(makeEvent("breakpoint", ["first"]));
    activeMock?.enqueue(makeEvent("exception", ["second"]));
    await waitForEvents(daemon, sessionId, 2);

    const first = (await daemon.request(
      DaemonCommands.await,
      { timeoutMs: 1000, mode: "all" },
      sessionId,
    )) as { seq: number; event: DebugEvent } | null;
    const second = (await daemon.request(
      DaemonCommands.await,
      { timeoutMs: 1000, mode: "all" },
      sessionId,
    )) as { seq: number; event: DebugEvent } | null;
    const third = (await daemon.request(
      DaemonCommands.await,
      { timeoutMs: 80, mode: "all" },
      sessionId,
    )) as { seq: number; event: DebugEvent } | null;

    expect(first?.event.type).toBe("breakpoint");
    expect(second?.event.type).toBe("exception");
    expect(second?.seq).toBeGreaterThan(first?.seq ?? 0);
    expect(third).toBeNull();
  });
});

describe("daemon output and frames", () => {
  it("extracts DAP-shaped output data", async () => {
    const { daemon, sessionId } = await startFixture();
    activeMock?.enqueue(makeEvent("output", { data: ["hello\n"], stream: "stdout" }));
    await waitForEvents(daemon, sessionId, 1);

    const output = (await daemon.request(DaemonCommands.output, {}, sessionId)) as {
      lines: string[];
      dropped: number;
      supported: boolean;
    };
    expect(output.supported).toBe(true);
    expect(output.lines).toEqual(["hello\n"]);
    expect(output.dropped).toBe(0);
  });

  it("reports dropped buffer events", async () => {
    const { daemon, sessionId } = await startFixture(2);
    activeMock?.enqueue(makeEvent("output", ["one"]));
    activeMock?.enqueue(makeEvent("output", ["two"]));
    activeMock?.enqueue(makeEvent("output", ["three"]));
    await new Promise((resolve) => setTimeout(resolve, 120));

    const output = (await daemon.request(DaemonCommands.output, {}, sessionId)) as {
      lines: string[];
      dropped: number;
    };
    expect(output.dropped).toBe(1);
    expect(output.lines).toEqual(["two", "three"]);
  });

  it("returns response_too_large instead of timing out", async () => {
    const { daemon, sessionId } = await startFixture();
    activeMock?.setLargeThreads(33 * 1024 * 1024);

    const started = Date.now();
    const error = await daemon
      .request(DaemonCommands.invoke, { method: "threads", args: [] }, sessionId, 3000)
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DaemonError);
    expect((error as DaemonError).code).toBe("response_too_large");
    expect(Date.now() - started).toBeLessThan(2500);
  });
});

describe("EventBuffer dropped accounting", () => {
  it("counts evicted events", () => {
    const buffer = new EventBuffer(2);
    buffer.push(makeEvent("output", ["1"]));
    buffer.push(makeEvent("output", ["2"]));
    buffer.push(makeEvent("output", ["3"]));
    expect(buffer.size()).toBe(2);
    expect(buffer.dropped).toBe(1);
  });
});