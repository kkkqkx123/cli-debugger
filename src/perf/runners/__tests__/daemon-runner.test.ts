/**
 * Unit tests for the daemon-backed command runner (src/perf/runners/daemon-runner.ts)
 */

import { describe, expect, it, vi } from "vitest";
import { DaemonCommandRunner, deduplicateWatchEntries, isPerfIpcClient } from "../daemon-runner.js";
import type { PerfIpcClient } from "../daemon-runner.js";

function makeClient(handler?: (command: string, params?: Record<string, unknown>) => unknown): {
  client: PerfIpcClient;
  request: ReturnType<typeof vi.fn>;
} {
  const request = vi.fn(async (command: string, params?: Record<string, unknown>) =>
    handler ? handler(command, params) : {},
  );
  return { client: { request } as unknown as PerfIpcClient, request };
}

describe("deduplicateWatchEntries", () => {
  it("drops duplicates and sorts by sequence", () => {
    const seen = new Set<number>([2]);
    const entries = [
      { seq: 3, point: { p: "c" } },
      { seq: 1, point: { p: "a" } },
      { seq: 3, point: { p: "c-dup" } },
      { seq: 2, point: { p: "b-seen" } },
      { seq: 1, point: { p: "a-dup" } },
    ];
    const fresh = deduplicateWatchEntries(entries as never, seen);
    expect(fresh.map((e) => e.seq)).toEqual([1, 3]);
    expect(fresh[0]?.point).toEqual({ p: "a" });
    expect(fresh[1]?.point).toEqual({ p: "c" });
  });

  it("returns an empty list for empty input", () => {
    expect(deduplicateWatchEntries([], new Set())).toEqual([]);
  });
});

describe("isPerfIpcClient", () => {
  it("accepts objects with a request function", () => {
    expect(isPerfIpcClient({ request: async () => {} })).toBe(true);
    expect(isPerfIpcClient(null)).toBe(false);
    expect(isPerfIpcClient({ request: "nope" })).toBe(false);
    expect(isPerfIpcClient(42)).toBe(false);
  });
});

describe("DaemonCommandRunner.run", () => {
  it("proxies the tool basename and args to the daemon", async () => {
    const { client, request } = makeClient(() => ({ exitCode: 0, stdout: "ok", stderr: "" }));
    const runner = new DaemonCommandRunner(client);
    const result = await runner.run("/usr/bin/perf", ["stat", "-e", "cycles"], {
      timeout: 10_000,
      maxOutputBytes: 1024,
      rawArgs: true,
      allowDestructive: false,
    });
    expect(result).toEqual({ exitCode: 0, stdout: "ok", stderr: "" });
    expect(request).toHaveBeenCalledWith("perfRun", {
      tool: "perf",
      args: ["stat", "-e", "cycles"],
      options: { timeout: 10_000, maxOutputBytes: 1024, rawArgs: true, allowDestructive: false },
    });
  });

  it("omits unspecified options", async () => {
    const { client, request } = makeClient(() => ({}));
    const runner = new DaemonCommandRunner(client);
    await runner.run("jstack", []);
    expect(request.mock.calls[0]?.[1]).toEqual({ tool: "jstack", args: [], options: {} });
  });

  it("uses a custom command name when provided", async () => {
    const { client, request } = makeClient(() => ({}));
    const runner = new DaemonCommandRunner(client, "perfRunRemote");
    await runner.run("perf", []);
    expect(request.mock.calls[0]?.[0]).toBe("perfRunRemote");
  });
});

describe("DaemonCommandRunner.runAsync", () => {
  it("wait() resolves with the proxied result", async () => {
    const { client } = makeClient(() => ({ exitCode: 0, stdout: "data", stderr: "" }));
    const runner = new DaemonCommandRunner(client);
    const handle = await runner.runAsync("perf", ["record"]);
    const result = await handle.wait();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("data");
  });

  it("wait() reports exit code 130 after cancel()", async () => {
    const { client } = makeClient(() => ({ exitCode: 0, stdout: "", stderr: "" }));
    const runner = new DaemonCommandRunner(client);
    const handle = await runner.runAsync("perf", ["record"]);
    await handle.cancel();
    const result = await handle.wait();
    expect(result.exitCode).toBe(130);
  });
});

describe("DaemonCommandRunner.watch", () => {
  const target = { pid: 1, runtime: "jvm", source: "pid" } as never;

  it("throws when perfWatchStart does not return a watch id", async () => {
    const { client } = makeClient((command) => (command === "perfWatchStart" ? {} : { done: true }));
    const runner = new DaemonCommandRunner(client);
    await expect(runner.watch(target)).rejects.toThrow(/watch id/);
  });

  it("streams points, alerts and degradations until done", async () => {
    const { client, request } = makeClient((command) => {
      if (command === "perfWatchStart") return { watchId: "w-1" };
      if (command === "perfWatchPoll") {
        const afterSeq = (request.mock.calls.filter((c) => c[0] === "perfWatchPoll").length);
        if (afterSeq === 1) {
          return {
            points: [
              { seq: 1, point: { cpu: 10, rss: 100, threads: 3 } },
              { seq: 2, point: { cpu: 20, rss: 110, threads: 4 } },
              { seq: 1, point: { cpu: 99, rss: 0, threads: 0 } }, // duplicate
            ],
            alerts: [{ expression: "cpu>50", at: 2, value: 60 }],
            degradations: [{ tool: "perf", reason: "no symbol" }],
            done: false,
          };
        }
        return { points: [], alerts: [], done: true, cancelled: false, reason: "completed" };
      }
      return {};
    });
    const runner = new DaemonCommandRunner(client);
    const onPoint = vi.fn();
    const result = await runner.watch(target, { onPoint, intervalMs: 10 });

    expect(result.execution).toBe("daemon");
    expect(result.cancelled).toBe(false);
    expect(result.reason).toBe("completed");
    expect(result.points).toHaveLength(2);
    expect(onPoint).toHaveBeenCalledTimes(2);
    expect(result.alerts).toEqual([{ expression: "cpu>50", at: 2, value: 60 }]);
    expect(result.degradations).toEqual([{ tool: "perf", reason: "no symbol" }]);
    expect(request.mock.calls.filter((c) => c[0] === "perfWatchStop")).toHaveLength(1);
    // Poll requests carry the highest seen sequence
    const pollCalls = request.mock.calls.filter((c) => c[0] === "perfWatchPoll");
    expect(pollCalls[0]?.[1]).toMatchObject({ watchId: "w-1", afterSeq: 0 });
    expect(pollCalls[1]?.[1]).toMatchObject({ afterSeq: 2 });
  });

  it("reports cancellation when the signal aborts mid-stream", async () => {
    const controller = new AbortController();
    const { client, request } = makeClient((command) => {
      if (command === "perfWatchStart") return { watchId: "w-2" };
      if (command === "perfWatchPoll") {
        controller.abort();
        return { points: [], alerts: [], done: false };
      }
      return {};
    });
    const runner = new DaemonCommandRunner(client);
    const result = await runner.watch(target, { signal: controller.signal, intervalMs: 10 });
    expect(result.cancelled).toBe(true);
    expect(result.reason).toBe("cancelled");
    // The abort path stops the watch explicitly, then the finally block stops again
    expect(request.mock.calls.filter((c) => c[0] === "perfWatchStop")).toHaveLength(2);
  });

  it("reports server-side cancellation with the daemon reason", async () => {
    const { client } = makeClient((command) => {
      if (command === "perfWatchStart") return { watchId: "w-3" };
      if (command === "perfWatchPoll") return { points: [], done: true, cancelled: true, reason: "target-exited" };
      return {};
    });
    const runner = new DaemonCommandRunner(client);
    const result = await runner.watch(target, { intervalMs: 10 });
    expect(result.cancelled).toBe(true);
    expect(result.reason).toBe("target-exited");
  });

  it("defaults the reason to completed/cancelled when the daemon omits it", async () => {
    const { client } = makeClient((command) => {
      if (command === "perfWatchStart") return { watchId: "w-4" };
      if (command === "perfWatchPoll") return { points: [], done: true, cancelled: true };
      return {};
    });
    const runner = new DaemonCommandRunner(client);
    const result = await runner.watch(target, { intervalMs: 10 });
    expect(result.reason).toBe("cancelled");

    const { client: client2 } = makeClient((command) => {
      if (command === "perfWatchStart") return { watchId: "w-5" };
      if (command === "perfWatchPoll") return { points: [], done: true };
      return {};
    });
    const result2 = await new DaemonCommandRunner(client2).watch(target, { intervalMs: 10 });
    expect(result2.reason).toBe("completed");
  });

  it("survives perfWatchStop cleanup failures", async () => {
    const { client } = makeClient((command) => {
      if (command === "perfWatchStart") return { watchId: "w-6" };
      if (command === "perfWatchStop") throw new Error("already gone");
      if (command === "perfWatchPoll") return { points: [], done: true };
      return {};
    });
    const runner = new DaemonCommandRunner(client);
    const result = await runner.watch(target, { intervalMs: 10 });
    expect(result.points).toEqual([]);
  });
});

describe("DaemonCommandRunner artifact helpers", () => {
  it("resolveTarget() proxies params", async () => {
    const { client, request } = makeClient(() => ({ pid: 42 }));
    const runner = new DaemonCommandRunner(client);
    const resolved = await runner.resolveTarget({ pid: 42, runtime: "jvm" });
    expect(resolved).toEqual({ pid: 42 });
    expect(request).toHaveBeenCalledWith("perfResolveTarget", { pid: 42, runtime: "jvm" });
  });

  it("pullArtifact() requests the path with a byte cap", async () => {
    const { client, request } = makeClient(() => ({ path: "/tmp/a.jfr", bytes: 3, base64: "YWJj" }));
    const runner = new DaemonCommandRunner(client);
    const artifact = await runner.pullArtifact("/tmp/a.jfr", 1024);
    expect(artifact.base64).toBe("YWJj");
    expect(request).toHaveBeenCalledWith("perfArtifact", { path: "/tmp/a.jfr", maxBytes: 1024 });
  });

  it("readFile() decodes the base64 payload", async () => {
    const { client } = makeClient(() => ({ path: "/tmp/a.hprof", bytes: 5, base64: Buffer.from("hello").toString("base64") }));
    const runner = new DaemonCommandRunner(client);
    const content = await runner.readFile("/tmp/a.hprof");
    expect(content.toString("utf8")).toBe("hello");
  });
});
