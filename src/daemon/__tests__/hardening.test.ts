import { describe, it, expect, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { DaemonServer } from "../server.js";
import { DaemonClient } from "../client.js";
import { DaemonCommands, PROTOCOL_VERSION, deserializeValue, serializeValue } from "../protocol.js";
import { registerProtocol } from "../../protocol/client.js";
import type { DebugProtocol } from "../../protocol/base.js";
import type { DebugEvent, DebugEventType } from "../../types/debug.js";

interface MockClient extends DebugProtocol {
  enqueue: (event: DebugEvent) => void;
}

let queue: DebugEvent[] = [];
const mock = {
  connect: async () => {},
  close: async () => {},
  isConnected: () => true,
  protocolName: () => "mock-hardening",
  supportedLanguages: () => ["mock"],
  version: async () => ({ protocolVersion: "1", runtimeName: "mock", runtimeVersion: "1" }),
  capabilities: async () => ({}),
  threads: async () => [],
  stack: async () => [],
  threadState: async () => "suspended",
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
  waitForEvent: async (timeout?: number) => {
    if (queue.length > 0) return queue.shift() as DebugEvent;
    await new Promise((resolve) => setTimeout(resolve, Math.min(timeout ?? 50, 50)));
    return null;
  },
  enqueue: (event: DebugEvent) => {
    queue.push(event);
  },
} as unknown as MockClient;

registerProtocol("mock-hardening", () => mock);

const servers: DaemonServer[] = [];
const clients: DaemonClient[] = [];
let counter = 0;

async function startFixture(): Promise<{ server: DaemonServer; daemon: DaemonClient }> {
  counter++;
  const socketPath = path.join(
    os.tmpdir(),
    `cli-debugger-hardening-${process.pid}-${counter}`,
  );
  const server = new DaemonServer({ socketPath, pollIntervalMs: 20 });
  await server.start();
  servers.push(server);
  const daemon = await DaemonClient.connect(server.socketPath);
  clients.push(daemon);
  return { server, daemon };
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
    const events = (await daemon.request(
      DaemonCommands.events,
      { since: 0 },
      sessionId,
    )) as unknown[];
    if (events.length >= count) return;
    if (Date.now() - start > timeoutMs) throw new Error("event wait timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const server of servers.splice(0)) await server.stop().catch(() => {});
  queue = [];
});

afterAll(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const server of servers.splice(0)) await server.stop().catch(() => {});
});

describe("daemon hardening", () => {
  it("round-trips Date, bigint, undefined and cycles", () => {
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    const input = {
      date: new Date("2026-01-02T03:04:05.000Z"),
      big: BigInt(42),
      empty: undefined,
      cycle,
    };
    const output = deserializeValue(serializeValue(input)) as {
      date: Date;
      big: bigint;
      empty: unknown;
      cycle: { self: unknown };
    };
    expect(output.date).toBeInstanceOf(Date);
    expect(output.big).toBe(BigInt(42));
    expect(output.empty).toBeUndefined();
    expect(output.cycle.self).toBeUndefined();
  });

  it("negotiates the protocol version and reports registered protocols", async () => {
    const { daemon } = await startFixture();
    const hello = (await daemon.request(DaemonCommands.hello, {
      protocolVersion: PROTOCOL_VERSION,
    })) as { protocolVersion: number; protocols: string[] };
    expect(hello.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(hello.protocols).toContain("mock-hardening");
  });

  it("binds state requests to the connection's attached session", async () => {
    const { server, daemon } = await startFixture();
    const first = (await daemon.request(DaemonCommands.debug, {
      config: { protocol: "mock-hardening", host: "127.0.0.1", port: 1, timeout: 1000 },
    })) as { sessionId: string };
    const second = (await daemon.request(DaemonCommands.debug, {
      config: { protocol: "mock-hardening", host: "127.0.0.1", port: 2, timeout: 1000 },
    })) as { sessionId: string };

    const clientA = await DaemonClient.connect(server.socketPath);
    const clientB = await DaemonClient.connect(server.socketPath);
    clients.push(clientA, clientB);
    await clientA.request(DaemonCommands.attach, { sessionId: first.sessionId });
    await clientB.request(DaemonCommands.attach, { sessionId: second.sessionId });

    await clientA.request(DaemonCommands.state, { activeThreadId: "thread-a" });
    await clientB.request(DaemonCommands.state, { activeThreadId: "thread-b" });

    const stateA = (await clientA.request(DaemonCommands.state, {})) as {
      activeThreadId?: string;
    };
    const stateB = (await clientB.request(DaemonCommands.state, {})) as {
      activeThreadId?: string;
    };
    expect(stateA.activeThreadId).toBe("thread-a");
    expect(stateB.activeThreadId).toBe("thread-b");
    expect(first.sessionId).not.toBe(second.sessionId);
  });

  it("does not return historical stops in new mode but does in all mode", async () => {
    const { daemon } = await startFixture();
    const session = (await daemon.request(DaemonCommands.debug, {
      config: { protocol: "mock-hardening", host: "127.0.0.1", port: 3, timeout: 1000 },
    })) as { sessionId: string };

    queue.push(makeEvent("breakpoint"));
    await waitForEvents(daemon, session.sessionId, 1);

    const fresh = await daemon.awaitStop(120, session.sessionId, undefined, "new");
    expect(fresh).toBeNull();
    const historical = (await daemon.awaitStop(
      1000,
      session.sessionId,
      undefined,
      "all",
    )) as { event: DebugEvent } | null;
    expect(historical?.event.type).toBe("breakpoint");
  });

  it("exposes the latest sequence without consuming events", async () => {
    const { daemon } = await startFixture();
    const session = (await daemon.request(DaemonCommands.debug, {
      config: { protocol: "mock-hardening", host: "127.0.0.1", port: 4, timeout: 1000 },
    })) as { sessionId: string };
    queue.push(makeEvent("output", ["line"]));
    await waitForEvents(daemon, session.sessionId, 1);
    const seq = await daemon.latestSeq(session.sessionId);
    expect(seq).toBeGreaterThan(0);
    const events = (await daemon.request(
      DaemonCommands.events,
      { since: 0 },
      session.sessionId,
    )) as unknown[];
    expect(events).toHaveLength(1);
  });
});