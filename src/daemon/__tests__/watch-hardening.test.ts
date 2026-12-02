/**
 * Daemon watch hardening (P3 gaps)
 *
 * Covers upfront signal and alert rejection, watch session visibility in
 * status, and TTL eviction of completed sessions.
 */

import { describe, it, expect, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { DaemonServer } from "../server.js";
import { DaemonClient } from "../client.js";
import { registerProtocol, clearRegistry } from "../../protocol/client.js";
import type { DebugProtocol } from "../../protocol/base.js";

function createMockClient(): DebugProtocol {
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
    fields: async () => {},
    setField: async () => {},
    waitForEvent: async (timeout?: number) => {
      await new Promise((r) => setTimeout(r, Math.min(timeout ?? 200, 200)));
      return null;
    },
  } as unknown as DebugProtocol;
}

registerProtocol("mock-hardening", () => createMockClient());

const servers: DaemonServer[] = [];
const clients: DaemonClient[] = [];
let counter = 0;

async function startFixture(): Promise<{ server: DaemonServer; daemon: DaemonClient }> {
  counter++;
  const socketPath = path.join(os.tmpdir(), `cli-debugger-watch-harden-${process.pid}-${counter}`);
  const server = new DaemonServer({ socketPath, pollIntervalMs: 30 });
  await server.start();
  servers.push(server);
  const daemon = await DaemonClient.connect(server.socketPath);
  clients.push(daemon);
  return { server, daemon };
}

afterAll(async () => {
  for (const c of clients.splice(0)) {
    try {
      c.close();
    } catch {
      // Ignore
    }
  }
  for (const s of servers.splice(0)) {
    await s.stop().catch(() => {});
  }
  clearRegistry();
});

describe("daemon watch hardening", () => {
  it("rejects unknown signals and invalid alerts before creating a session", async () => {
    const { daemon } = await startFixture();
    await expect(
      daemon.startPerfWatch({ target: { pid: process.pid }, signals: ["nope"], intervalMs: 500 }),
    ).rejects.toThrow(/Unsupported watch signal/);
    await expect(
      daemon.startPerfWatch({ target: { pid: process.pid }, signals: ["cpu"], alerts: ["bad"], intervalMs: 500 }),
    ).rejects.toThrow(/Invalid alert/);
    await expect(
      daemon.startPerfWatch({ target: { port: -1 }, signals: ["cpu"], intervalMs: 500 }),
    ).rejects.toThrow();
  }, 15000);

  it("resolves a pid target on the daemon host", async () => {
    const { daemon } = await startFixture();
    const started = await daemon.startPerfWatch({
      target: { pid: process.pid, runtime: "unknown" },
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 800,
      maxPoints: 5,
    });
    expect(typeof started.watchId).toBe("string");
    const deadline = Date.now() + 8000;
    for (;;) {
      const polled = await daemon.pollPerfWatch(started.watchId, 0);
      if (polled.done) {
        expect(polled.points.length).toBeGreaterThan(0);
        break;
      }
      if (Date.now() > deadline) {
        throw new Error("watch did not finish");
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    await daemon.stopPerfWatch(started.watchId);
  }, 15000);

  it("exposes watch sessions in status and evicts expired completed sessions", async () => {
    const { server, daemon } = await startFixture();
    const started = await daemon.startPerfWatch({
      target: { pid: process.pid },
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 700,
      maxPoints: 5,
    });
    const statusRunning = (await daemon.status()) as { watchSessions?: { count: number; running: number; ids: string[] } };
    expect(statusRunning.watchSessions?.count).toBeGreaterThanOrEqual(1);
    expect(statusRunning.watchSessions?.ids).toContain(started.watchId);

    const deadline = Date.now() + 8000;
    for (;;) {
      const polled = await daemon.pollPerfWatch(started.watchId, 0);
      if (polled.done) {
        break;
      }
      if (Date.now() > deadline) {
        throw new Error("watch did not finish");
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    // Age the completed session beyond TTL, then trigger a sweep with a new start.
    const sessions = (server as unknown as { watchSessions: Map<string, { doneAt?: number; lastAccessAt: number }> }).watchSessions;
    const session = sessions.get(started.watchId);
    expect(session).toBeDefined();
    if (session?.doneAt !== undefined) {
      session.doneAt = Date.now() - 61_000;
    }
    const next = await daemon.startPerfWatch({
      target: { pid: process.pid },
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 700,
      maxPoints: 5,
    });
    expect(sessions.has(started.watchId)).toBe(false);
    expect(sessions.has(next.watchId)).toBe(true);
    await daemon.stopPerfWatch(next.watchId).catch(() => undefined);
  }, 15000);
});
