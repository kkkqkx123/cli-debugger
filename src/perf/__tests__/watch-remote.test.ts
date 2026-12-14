/**
 * Remote watch executor tests
 *
 * Verifies client-side deduplication and ordering, executor injection
 * in runWatch, local sampling semantics and daemon polling behavior
 * with a fake IPC client.
 */

import { describe, it, expect } from "vitest";
import { DaemonCommandRunner, deduplicateWatchEntries } from "../runners/daemon-runner.js";
import type { DaemonWatchEntry } from "../runners/daemon-runner.js";
import { runWatch } from "../observe/watch.js";
import type { TimelinePoint } from "../diagnostics/diagnose.js";

function point(t: number): TimelinePoint {
  return { t, cpuPercent: 1, rssBytes: 100, threadCount: 2 };
}

describe("deduplicateWatchEntries", () => {
  it("drops duplicates and sorts by sequence", () => {
    const seen = new Set<number>([1]);
    const entries: DaemonWatchEntry[] = [
      { seq: 3, point: point(20) },
      { seq: 2, point: point(10) },
      { seq: 1, point: point(0) },
      { seq: 2, point: point(10) },
    ];
    const fresh = deduplicateWatchEntries(entries, seen);
    expect(fresh.map((entry) => entry.seq)).toEqual([2, 3]);
  });

  it("handles out-of-order batches", () => {
    const seen = new Set<number>();
    const entries: DaemonWatchEntry[] = [
      { seq: 5, point: point(40) },
      { seq: 4, point: point(30) },
      { seq: 6, point: point(50) },
    ];
    const fresh = deduplicateWatchEntries(entries, seen);
    expect(fresh.map((entry) => entry.seq)).toEqual([4, 5, 6]);
  });
});

describe("runWatch local semantics", () => {
  it("samples locally with duration and execution markers", async () => {
    const seen: TimelinePoint[] = [];
    const result = await runWatch(
      { pid: process.pid, runtime: "unknown", source: "pid" },
      {
        signals: ["cpu", "rss"],
        intervalMs: 500,
        durationMs: 1200,
        maxPoints: 10,
        onPoint: (entry) => seen.push(entry),
      },
    );
    expect(result.points.length).toBeGreaterThanOrEqual(2);
    expect(result.points.length).toBe(seen.length);
    expect(result.execution).toBe("local");
    expect(result.reason).toBe("duration");
    expect(result.cancelled).toBe(false);
  });

  it("respects maxPoints with a matching reason", async () => {
    const result = await runWatch(
      { pid: process.pid, runtime: "unknown", source: "pid" },
      { signals: ["cpu"], intervalMs: 500, durationMs: 10_000, maxPoints: 2 },
    );
    expect(result.points.length).toBe(2);
    expect(result.reason).toBe("maxPoints");
  });

  it("marks cancelled when the abort signal fires", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 600);
    const result = await runWatch(
      { pid: process.pid, runtime: "unknown", source: "pid" },
      { signals: ["cpu"], intervalMs: 500, durationMs: 10_000, signal: controller.signal },
    );
    expect(result.cancelled).toBe(true);
    expect(result.reason).toBe("cancelled");
  });

  it("delegates to an injected executor without local sampling", async () => {
    let localPoints = 0;
    const result = await runWatch(
      { pid: 123, runtime: "unknown", source: "pid" },
      {
        signals: ["cpu"],
        intervalMs: 500,
        durationMs: 1000,
        executor: {
          watch: async () => ({
            points: [point(0)],
            alerts: [],
            degradations: [],
            cancelled: false,
            reason: "completed",
            execution: "daemon" as const,
          }),
        },
        onPoint: () => {
          localPoints++;
        },
      },
    );
    expect(result.execution).toBe("daemon");
    expect(result.points).toHaveLength(1);
    expect(localPoints).toBe(0);
  });
});

describe("DaemonCommandRunner.watch", () => {
  function createScriptedClient(script: Array<{
    points: DaemonWatchEntry[];
    done: boolean;
    cancelled?: boolean;
    reason?: string;
  }>): { client: { request: (command: string, params?: Record<string, unknown>) => Promise<unknown> }; calls: string[] } {
    const calls: string[] = [];
    let pollIndex = 0;
    const client = {
      request: async (command: string, params?: Record<string, unknown>): Promise<unknown> => {
        calls.push(command);
        if (command === "perfWatchStart") {
          return { watchId: "watch-1" };
        }
        if (command === "perfWatchPoll") {
          const step = script[Math.min(pollIndex, script.length - 1)]!;
          pollIndex++;
          const afterSeq = Number(params?.["afterSeq"] ?? 0);
          return {
            points: step.points.filter((entry) => entry.seq > afterSeq),
            alerts: [],
            degradations: [],
            done: step.done,
            cancelled: step.cancelled ?? false,
            reason: step.reason ?? (step.done ? "duration" : "running"),
          };
        }
        if (command === "perfWatchStop") {
          return { stopped: true, done: true, cancelled: false };
        }
        throw new Error(`unexpected command ${command}`);
      },
    };
    return { client, calls };
  }

  it("streams points in order and dedups repeats", async () => {
    const { client } = createScriptedClient([
      {
        points: [
          { seq: 2, point: point(10) },
          { seq: 1, point: point(0) },
        ],
        done: false,
      },
      {
        points: [
          { seq: 2, point: point(10) },
          { seq: 3, point: point(20) },
        ],
        done: true,
        reason: "duration",
      },
    ]);
    const runner = new DaemonCommandRunner(client);
    const emitted: TimelinePoint[] = [];
    const result = await runner.watch(
      { pid: 7, runtime: "unknown", source: "pid" },
      {
        signals: ["cpu"],
        intervalMs: 500,
        durationMs: 2000,
        onPoint: (entry) => emitted.push(entry),
      },
    );
    expect(result.points.map((entry) => entry.t)).toEqual([0, 10, 20]);
    expect(emitted.map((entry) => entry.t)).toEqual([0, 10, 20]);
    expect(result.execution).toBe("daemon");
    expect(result.reason).toBe("duration");
  });

  it("cancels the remote session when the abort signal fires", async () => {
    const stops: string[] = [];
    const client = {
      request: async (command: string): Promise<unknown> => {
        if (command === "perfWatchStart") {
          return { watchId: "watch-cancel" };
        }
        if (command === "perfWatchPoll") {
          await new Promise((r) => setTimeout(r, 1200));
          return { points: [], alerts: [], degradations: [], done: false, cancelled: false, reason: "running" };
        }
        if (command === "perfWatchStop") {
          stops.push(command);
          return { stopped: true, done: true, cancelled: true };
        }
        throw new Error(`unexpected ${command}`);
      },
    };
    const runner = new DaemonCommandRunner(client);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const result = await runner.watch(
      { pid: 7, runtime: "unknown", source: "pid" },
      { signals: ["cpu"], intervalMs: 500, durationMs: 10_000, signal: controller.signal },
    );
    expect(result.cancelled).toBe(true);
    expect(result.reason).toBe("cancelled");
    expect(stops.length).toBeGreaterThanOrEqual(1);
  });

  it("always releases the remote session after normal completion", async () => {
    const { client, calls } = createScriptedClient([
      { points: [{ seq: 1, point: point(0) }], done: true, reason: "duration" },
    ]);
    const runner = new DaemonCommandRunner(client);
    await runner.watch(
      { pid: 7, runtime: "unknown", source: "pid" },
      { signals: ["cpu"], intervalMs: 500, durationMs: 1000 },
    );
    expect(calls).toContain("perfWatchStart");
    expect(calls).toContain("perfWatchPoll");
    expect(calls).toContain("perfWatchStop");
  });
});
