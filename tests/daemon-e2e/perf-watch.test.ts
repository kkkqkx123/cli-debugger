/**
 * Daemon continuous sampling e2e (P2 perfWatch)
 *
 * Verifies the full remote sampling chain over a real daemon socket:
 * start on the target host, streaming poll with sequence ordering,
 * cancel cleanup, constraint handling and JSON Lines output.
 */

import { describe, it, expect, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonClient } from "../../src/daemon/index.js";
import { DaemonCommands } from "../../src/daemon/index.js";
import { DaemonCommandRunner } from "../../src/perf/daemon-runner.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));

const activeSockets: string[] = [];
const activeClients: DaemonClient[] = [];

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(process.execPath, [CLI, ...args], {
      timeout: 30000,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (err) {
    const failure = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

function socketPath(name: string): string {
  const socket = path.join(
    os.tmpdir(),
    `cli-debugger-perf-watch-${process.pid}-${Date.now()}-${name}.sock`,
  );
  activeSockets.push(socket);
  return socket;
}

afterEach(async () => {
  for (const client of activeClients.splice(0)) {
    try {
      client.close();
    } catch {
      // Ignore
    }
  }
  for (const socket of activeSockets.splice(0)) {
    await run(["daemon", "stop", "--socket", socket]).catch(() => undefined);
    fs.rmSync(socket, { force: true });
    fs.rmSync(`${socket}.token`, { force: true });
  }
});

describe("daemon continuous sampling e2e", () => {
  it("samples remotely and streams ordered points with alerts", async () => {
    const socket = socketPath("stream");
    const started = await run(["daemon", "start", "--socket", socket]);
    expect(started.code).toBe(0);
    const client = await DaemonClient.connect(socket);
    activeClients.push(client);

    const runner = new DaemonCommandRunner(client);
    const emitted: number[] = [];
    const result = await runner.watch(
      { pid: process.pid, runtime: "unknown", source: "pid" },
      {
        signals: ["cpu", "rss"],
        intervalMs: 500,
        durationMs: 1500,
        maxPoints: 10,
        alerts: ["rss>1B"],
        onPoint: (point) => {
          emitted.push(point.t);
        },
      },
    );
    expect(result.execution).toBe("daemon");
    expect(result.cancelled).toBe(false);
    expect(result.reason).toBe("duration");
    expect(result.points.length).toBeGreaterThanOrEqual(2);
    expect(emitted).toHaveLength(result.points.length);
    expect(result.alerts.length).toBeGreaterThan(0);
    // Points arrive in time order
    for (let index = 1; index < emitted.length; index++) {
      expect(emitted[index]!).toBeGreaterThanOrEqual(emitted[index - 1]!);
    }
  });

  it("leaves no residual sampling after cancel", async () => {
    const socket = socketPath("cancel");
    const started = await run(["daemon", "start", "--socket", socket]);
    expect(started.code).toBe(0);
    const client = await DaemonClient.connect(socket);
    activeClients.push(client);

    const handle = await client.startPerfWatch({
      target: { pid: process.pid, runtime: "unknown", source: "pid" },
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 30_000,
      maxPoints: 100,
    });
    await new Promise((r) => setTimeout(r, 800));
    await client.stopPerfWatch(handle.watchId);
    await new Promise((r) => setTimeout(r, 900));
    const polled = await client.pollPerfWatch(handle.watchId, 0);
    expect(polled.cancelled).toBe(true);
    expect(polled.reason).toBe("cancelled");
    const count = polled.points.length;
    await new Promise((r) => setTimeout(r, 900));
    const again = await client.pollPerfWatch(handle.watchId, 0);
    expect(again.points.length).toBe(count);
  });

  it("keeps the session alive across client disconnect until cancelled", async () => {
    const socket = socketPath("disconnect");
    const started = await run(["daemon", "start", "--socket", socket]);
    expect(started.code).toBe(0);
    const client = await DaemonClient.connect(socket);
    activeClients.push(client);

    const handle = await client.startPerfWatch({
      target: { pid: process.pid, runtime: "unknown", source: "pid" },
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 5000,
      maxPoints: 20,
    });
    await new Promise((r) => setTimeout(r, 700));
    // Drop the transport without an explicit stop
    client.close();
    activeClients.splice(activeClients.indexOf(client), 1);

    const second = await DaemonClient.connect(socket);
    activeClients.push(second);
    const polled = await second.pollPerfWatch(handle.watchId, 0);
    expect(polled.points.length).toBeGreaterThan(0);
    // Explicit cancel still ends the orphaned session
    await second.stopPerfWatch(handle.watchId);
    await new Promise((r) => setTimeout(r, 900));
    const after = await second.pollPerfWatch(handle.watchId, 0);
    expect(after.cancelled).toBe(true);
  });

  it("ends with maxPoints reason and keeps single-execution perfRun working", async () => {
    const socket = socketPath("constraints");
    const started = await run(["daemon", "start", "--socket", socket]);
    expect(started.code).toBe(0);
    const client = await DaemonClient.connect(socket);
    activeClients.push(client);

    const handle = await client.startPerfWatch({
      target: { pid: process.pid, runtime: "unknown", source: "pid" },
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 30_000,
      maxPoints: 2,
    });
    const deadline = Date.now() + 8000;
    let polled;
    for (;;) {
      polled = await client.pollPerfWatch(handle.watchId, 0);
      if (polled.done) {
        break;
      }
      if (Date.now() > deadline) {
        throw new Error("watch did not finish");
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(polled.points.length).toBe(2);
    expect(polled.reason).toBe("maxPoints");

    const single = (await client.request(DaemonCommands.perfRun, {
      tool: "jps",
      args: ["-l"],
      options: {},
    })) as { exitCode: number };
    expect(single.exitCode).toBe(0);
  });

  it("runs dap perf watch locally with JSON Lines output", async () => {
    const result = await run([
      "perf",
      "watch",
      "--pid",
      String(process.pid),
      "--interval",
      "500ms",
      "--duration",
      "1200ms",
      "--json-lines",
    ]);
    expect(result.code).toBe(0);
    const lines = result.stdout.trim().split("\n").filter((line) => line.trim() !== "");
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      const parsed = JSON.parse(line) as { t: number };
      expect(typeof parsed.t).toBe("number");
    }
  });

  it("runs dap perf watch on the daemon host and marks execution", async () => {
    const socket = socketPath("cli");
    const started = await run(["daemon", "start", "--socket", socket]);
    expect(started.code).toBe(0);
    const result = await run([
      "--socket",
      socket,
      "perf",
      "watch",
      "--pid",
      String(process.pid),
      "--interval",
      "500ms",
      "--duration",
      "1200ms",
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"execution": "daemon"');
    expect(result.stdout).toContain('"reason"');
  });
});
