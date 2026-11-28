/**
 * Tests for DaemonProtocolClient (remote DebugProtocol adapter over IPC)
 */

import { describe, it, expect, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { DaemonServer } from "../server.js";
import { DaemonClient, remoteClientFactory } from "../index.js";
import { registerProtocol, clearRegistry } from "../../protocol/client.js";
import type { DebugProtocol } from "../../protocol/base.js";
import type { DebugEvent } from "../../types/debug.js";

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
    supportedLanguages: () => ["mock", "mocklang"],
    version: async () => ({ protocolVersion: "1.0", runtimeName: "mock", runtimeVersion: "1" }),
    capabilities: async () => ({ eval: true }),
    threads: async () => [
      {
        id: "7",
        name: "worker",
        state: "suspended",
        status: "suspended",
        isSuspended: true,
        isDaemon: false,
        priority: 5,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ],
    stack: async () => [{ id: "0", location: "app.ts:5", method: "run", line: 5, isNative: false }],
    threadState: async () => "suspended",
    suspend: async (...a: unknown[]) => record("suspend")(...a),
    resume: async (...a: unknown[]) => record("resume")(...a),
    stepInto: async (...a: unknown[]) => record("stepInto")(...a),
    stepOver: async (...a: unknown[]) => record("stepOver")(...a),
    stepOut: async (...a: unknown[]) => record("stepOut")(...a),
    setBreakpoint: async (location: string) => {
      record("setBreakpoint")(location);
      return "bp_9";
    },
    removeBreakpoint: async (...a: unknown[]) => record("removeBreakpoint")(...a),
    clearBreakpoints: async () => record("clearBreakpoints")(),
    breakpoints: async () => [{ id: "bp_9", location: "app.ts:5", enabled: true, hitCount: 2 }],
    locals: async () => [{ name: "count", type: "int", value: 3, isPrimitive: true, isNull: false }],
    fields: async () => [],
    setField: async () => record("setField")(),
    eval: async (expression: string) => {
      record("eval")(expression);
      return { value: `eval:${expression}`, error: null };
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

const servers: DaemonServer[] = [];
const clients: DaemonClient[] = [];
let counter = 0;

async function startRemote(): Promise<DebugProtocol> {
  counter++;
  const socketPath = path.join(os.tmpdir(), `cli-debugger-remote-test-${process.pid}-${counter}`);
  const server = new DaemonServer({ socketPath, pollIntervalMs: 30 });
  await server.start();
  servers.push(server);
  const daemon = await DaemonClient.connect(server.socketPath);
  clients.push(daemon);
  const factory = remoteClientFactory(daemon);
  return factory({ protocol: "mock", host: "127.0.0.1", port: 5005, timeout: 30000 });
}

afterAll(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop().catch(() => {});
  clearRegistry();
});

describe("DaemonProtocolClient", () => {
  it("should expose cached metadata synchronously", async () => {
    const client = await startRemote();
    expect(client.protocolName()).toBe("mock");
    expect(client.supportedLanguages()).toEqual(["mock", "mocklang"]);
    expect(client.isConnected()).toBe(true);
  });

  it("should forward execution control calls", async () => {
    const client = await startRemote();
    await client.resume("7");
    expect(lastMock?.calls["resume"]).toEqual([["7"]]);

    await client.stepInto("7");
    await client.stepOver("7");
    await client.stepOut("7");
    expect(lastMock?.calls["stepInto"]).toEqual([["7"]]);
    expect(lastMock?.calls["stepOver"]).toEqual([["7"]]);
    expect(lastMock?.calls["stepOut"]).toEqual([["7"]]);

    await client.suspend("7");
    expect(lastMock?.calls["suspend"]).toEqual([["7"]]);
  });

  it("should roundtrip threads with Date revival", async () => {
    const client = await startRemote();
    const threads = await client.threads();
    expect(threads).toHaveLength(1);
    expect(threads[0]!.id).toBe("7");
    expect(threads[0]!.createdAt).toBeInstanceOf(Date);
  });

  it("should forward breakpoint calls", async () => {
    const client = await startRemote();
    const bpId = await client.setBreakpoint("app.ts:5");
    expect(bpId).toBe("bp_9");
    expect(lastMock?.calls["setBreakpoint"]).toEqual([["app.ts:5"]]);

    const bps = await client.breakpoints();
    expect(bps[0]!.hitCount).toBe(2);

    await client.removeBreakpoint("bp_9");
    expect(lastMock?.calls["removeBreakpoint"]).toEqual([["bp_9"]]);
  });

  it("should forward variable inspection calls", async () => {
    const client = await startRemote();
    const locals = await client.locals("7", 0);
    expect(locals[0]!.name).toBe("count");
    expect(locals[0]!.value).toBe(3);
  });

  it("should forward extended eval calls", async () => {
    const client = await startRemote();
    const ext = client as DebugProtocol & {
      eval?: (expr: string, tid: string, frame: number) => Promise<{ value: string; error: string | null }>;
    };
    expect(typeof ext.eval).toBe("function");
    const result = await ext.eval!("x + 1", "7", 0);
    expect(result.value).toBe("eval:x + 1");
    expect(lastMock?.calls["eval"]).toEqual([["x + 1"]]);
  });

  it("should deliver waitForEvent from the daemon event buffer", async () => {
    const client = await startRemote();
    const pending = client.waitForEvent(2000);
    await new Promise((r) => setTimeout(r, 100));
    lastMock?.enqueue({ type: "output", threadId: "7", location: "app.ts:5", timestamp: new Date(), data: ["ping"] });

    const event = await pending;
    expect(event).not.toBeNull();
    expect(event?.type).toBe("output");
    expect(event?.timestamp).toBeInstanceOf(Date);
  });

  it("should stop the remote session on close", async () => {
    const client = await startRemote();
    await client.close();
    expect(client.isConnected()).toBe(false);
    expect(lastMock?.calls["close"]).toBeDefined();
  });
});
