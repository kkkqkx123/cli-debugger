/**
 * Tests for DaemonClient (request/response handling, watermarks, disconnects)
 */

import { describe, it, expect, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { DaemonServer } from "../server.js";
import { DaemonClient, DaemonError } from "../client.js";
import { DaemonCommands } from "../protocol.js";
import { registerProtocol, clearRegistry } from "../../protocol/client.js";
import type { DebugProtocol } from "../../protocol/base.js";
import type { DebugEvent, DebugEventType } from "../../types/debug.js";

// ─── Mock protocol client ────────────────────────────────────────────────────

interface MockClient extends DebugProtocol {
  enqueue: (e: DebugEvent) => void;
}

function createMockClient(): MockClient {
  const queue: DebugEvent[] = [];
  return {
    connect: async () => {},
    close: async () => {},
    isConnected: () => true,
    protocolName: () => "mock",
    supportedLanguages: () => ["mock"],
    version: async () => ({ protocolVersion: "1.0", runtimeName: "mock", runtimeVersion: "1" }),
    capabilities: async () => ({}),
    threads: async () => [],
    stack: async () => [],
    threadState: async () => "suspended",
    suspend: async () => {},
    resume: async () => {},
    stepInto: async () => {},
    stepOver: async () => {},
    stepOut: async () => {},
    setBreakpoint: async () => "bp_1",
    removeBreakpoint: async () => {},
    clearBreakpoints: async () => {},
    breakpoints: async () => [],
    locals: async () => [],
    fields: async () => [],
    setField: async () => {},
    waitForEvent: async (timeout?: number) => {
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
  const socketPath = path.join(os.tmpdir(), `cli-debugger-client-test-${process.pid}-${counter}`);
  const server = new DaemonServer({ socketPath, pollIntervalMs: 30 });
  await server.start();
  servers.push(server);
  const daemon = await DaemonClient.connect(server.socketPath);
  clients.push(daemon);
  return { server, daemon };
}

const MOCK_CONFIG = { protocol: "mock", host: "127.0.0.1", port: 5005, timeout: 30000 };

function makeEvent(type: string): DebugEvent {
  return { type: type as DebugEventType, threadId: "1", location: "main.ts:10", timestamp: new Date() };
}

afterAll(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop().catch(() => {});
  clearRegistry();
});

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("DaemonClient", () => {
  it("should reject pending requests immediately when the connection drops", async () => {
    const { server } = await startFixture();
    const client = await DaemonClient.connect(server.socketPath);
    clients.push(client);

    // An await that would normally wait long on the server side
    const pending = client.awaitStop(30000).catch((err: DaemonError) => err);

    // Drop the transport by closing the raw IPC connection
    (client as unknown as { conn: { close(): void } }).conn.close();

    const err = await pending;
    expect(err).toBeInstanceOf(DaemonError);
    expect((err as DaemonError).code).toBe("connection_closed");
  });

  it("should notify onClose listeners when the daemon stops", async () => {
    const { server, daemon } = await startFixture();

    const dropped = new Promise<void>((resolve) => daemon.onClose(resolve));
    await server.stop();
    await dropped;

    const index = clients.indexOf(daemon);
    if (index >= 0) clients.splice(index, 1);
  });

  it("should track per-session watermarks only from await responses", async () => {
    const { daemon } = await startFixture();
    const session = (await daemon.request(DaemonCommands.debug, { config: MOCK_CONFIG })) as {
      sessionId: string;
    };

    lastMock?.enqueue(makeEvent("breakpoint"));
    const start = Date.now();
    for (let i = 0; i < 100 && daemon.lastSeq === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const hit = (await daemon.awaitStop(2000, session.sessionId)) as { event: DebugEvent };
    expect(hit.event.type).toBe("breakpoint");
    expect(daemon.lastSeq).toBeGreaterThan(0);

    // Explicit sessionId uses the tracked watermark → no re-delivery
    const again = await daemon.awaitStop(150, session.sessionId);
    expect(again).toBeNull();
    expect(Date.now() - start).toBeLessThan(15000);

    // Closing the session clears the tracked watermark
    daemon.notifySessionClosed(session.sessionId);
    expect(daemon.lastSeq).toBe(0);
  });
});
