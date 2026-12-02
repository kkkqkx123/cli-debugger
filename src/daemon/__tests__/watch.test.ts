/**
 * Daemon continuous sampling (perfWatch) server tests
 *
 * Covers start / poll sequence, cancel cleanup, constraint handling,
 * invalid inputs and protocol version stability.
 */

import "../../perf/daemon.js";
import { describe, it, expect, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { DaemonServer } from "../server.js";
import { DaemonClient } from "../client.js";
import { DaemonCommands, PROTOCOL_VERSION } from "../protocol.js";
import { registerProtocol, clearRegistry } from "../../protocol/client.js";
import type { DebugProtocol } from "../../protocol/base.js";
import { registerPerfTool } from "../../perf/registry.js";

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

registerProtocol("mock", () => createMockClient());

registerPerfTool("test-echo", {
  name: "test-echo",
  platforms: ["any"],
  overhead: "low",
  check: async () => ({ available: true, suggestions: [] }),
  run: async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 0 }),
});

const servers: DaemonServer[] = [];
const clients: DaemonClient[] = [];
let counter = 0;

async function startFixture(): Promise<{ server: DaemonServer; daemon: DaemonClient }> {
  counter++;
  const socketPath = path.join(os.tmpdir(), `cli-debugger-watch-test-${process.pid}-${counter}`);
  const server = new DaemonServer({ socketPath, pollIntervalMs: 30 });
  await server.start();
  servers.push(server);
  const daemon = await DaemonClient.connect(server.socketPath);
  clients.push(daemon);
  return { server, daemon };
}

async function waitForDone(
  daemon: DaemonClient,
  watchId: string,
  timeoutMs = 8000,
): Promise<{ done: boolean; cancelled: boolean; reason: string; points: unknown[] }> {
  const start = Date.now();
  for (;;) {
    const polled = (await daemon.pollPerfWatch(watchId, 0)) as {
      done: boolean;
      cancelled: boolean;
      reason: string;
      points: unknown[];
    };
    if (polled.done) {
      return polled;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitForDone timeout");
    }
    await new Promise((r) => setTimeout(r, 100));
  }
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

describe("daemon perf watch", () => {
  it("starts sampling and polls points in sequence order", async () => {
    const { daemon } = await startFixture();
    const started = await daemon.startPerfWatch({
      target: { pid: process.pid, runtime: "unknown", source: "pid" },
      signals: ["cpu", "rss"],
      intervalMs: 500,
      durationMs: 1500,
      maxPoints: 10,
      alerts: [],
    });
    expect(typeof started.watchId).toBe("string");

    const first = await daemon.pollPerfWatch(started.watchId, 0);
    expect(Array.isArray(first.points)).toBe(true);
    expect(first.done).toBe(false);
    expect(first.reason).toBe("running");

    const done = await waitForDone(daemon, started.watchId);
    expect(done.points.length).toBeGreaterThanOrEqual(2);
    const seqs = (done.points as Array<{ seq: number }>).map((entry) => entry.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(seqs[0]).toBe(1);
    expect(done.reason).toBe("duration");
    expect(done.cancelled).toBe(false);

    const afterSeq = await daemon.pollPerfWatch(started.watchId, 1);
    expect(afterSeq.points.every((entry) => entry.seq > 1)).toBe(true);

    await daemon.stopPerfWatch(started.watchId);
  }, 15000);

  it("ends normally with maxPoints reason when the point limit is hit", async () => {
    const { daemon } = await startFixture();
    const started = await daemon.startPerfWatch({
      target: { pid: process.pid, runtime: "unknown", source: "pid" },
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 10_000,
      maxPoints: 2,
      alerts: [],
    });
    const done = await waitForDone(daemon, started.watchId);
    expect(done.points.length).toBe(2);
    expect(done.reason).toBe("maxPoints");
    expect(done.done).toBe(true);
    await daemon.stopPerfWatch(started.watchId);
  }, 15000);

  it("marks cancelled and stops the sampling loop on stop", async () => {
    const { daemon } = await startFixture();
    const started = await daemon.startPerfWatch({
      target: { pid: process.pid, runtime: "unknown", source: "pid" },
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 10_000,
      maxPoints: 10,
      alerts: [],
    });
    await new Promise((r) => setTimeout(r, 800));
    const stopped = await daemon.stopPerfWatch(started.watchId);
    expect(stopped.stopped).toBe(true);
    const polled = await waitForDone(daemon, started.watchId);
    expect(polled.cancelled).toBe(true);
    expect(polled.reason).toBe("cancelled");
    const countAfterStop = polled.points.length;
    await new Promise((r) => setTimeout(r, 900));
    const again = await daemon.pollPerfWatch(started.watchId, 0);
    expect(again.points.length).toBe(countAfterStop);
    // Stop is idempotent
    await daemon.stopPerfWatch(started.watchId);
  }, 15000);

  it.skipIf(process.platform !== "linux")("fires alerts for a trivially true threshold", async () => {
    const { daemon } = await startFixture();
    const started = await daemon.startPerfWatch({
      target: { pid: process.pid, runtime: "unknown", source: "pid" },
      signals: ["rss"],
      intervalMs: 500,
      durationMs: 1200,
      maxPoints: 10,
      alerts: ["rss>1B"],
    });
    const done = await waitForDone(daemon, started.watchId);
    expect(done.points.length).toBeGreaterThan(0);
    const polled = (await daemon.pollPerfWatch(started.watchId, 0)) as {
      alerts: Array<{ expression: string }>;
    };
    expect(polled.alerts.length).toBeGreaterThan(0);
    expect(polled.alerts[0]?.expression).toBe("rss>1B");
    await daemon.stopPerfWatch(started.watchId);
  }, 15000);

  it("rejects invalid watch parameters without starting a session", async () => {
    const { daemon } = await startFixture();
    await expect(
      daemon.startPerfWatch({
        target: { pid: process.pid, runtime: "unknown", source: "pid" },
        intervalMs: 100,
      }),
    ).rejects.toThrow();
    await expect(
      daemon.startPerfWatch({
        target: { pid: process.pid, runtime: "unknown", source: "pid" },
        durationMs: 20 * 60_000,
      }),
    ).rejects.toThrow();
    await expect(
      daemon.startPerfWatch({
        target: { pid: process.pid, runtime: "unknown", source: "pid" },
        maxPoints: 20_000,
      }),
    ).rejects.toThrow();
    await expect(daemon.startPerfWatch({ intervalMs: 500 })).rejects.toThrow();
    await expect(
      daemon.startPerfWatch({
        target: { pid: 0, runtime: "unknown", source: "pid" },
        intervalMs: 500,
      }),
    ).rejects.toThrow();
  }, 15000);

  it("rejects unknown watch ids", async () => {
    const { daemon } = await startFixture();
    await expect(daemon.pollPerfWatch("missing", 0)).rejects.toThrow(/not found/i);
    await expect(daemon.stopPerfWatch("missing")).rejects.toThrow(/not found/i);
  }, 15000);

  it("keeps single-execution perfRun working and protocol version fixed", async () => {
    const { daemon } = await startFixture();
    expect(PROTOCOL_VERSION).toBe(1);
    expect(DaemonCommands.perfWatchStart).toBe("perfWatchStart");
    expect(DaemonCommands.perfWatchPoll).toBe("perfWatchPoll");
    expect(DaemonCommands.perfWatchStop).toBe("perfWatchStop");
    const result = (await daemon.request(DaemonCommands.perfRun, {
      tool: "test-echo",
      args: [],
      options: {},
    })) as { exitCode: number };
    expect(result.exitCode).toBe(0);
  }, 15000);
});
