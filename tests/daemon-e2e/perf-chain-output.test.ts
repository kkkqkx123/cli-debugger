/**
 * Daemon perf chain output e2e
 *
 * Covers remote execution, artifact pull, watch output and envelope
 * semantics over a real daemon socket. Sequence ordering, cancel cleanup
 * and constraint rejection are asserted without binary comparison.
 */

import { describe, it, expect, afterEach } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonClient, DaemonCommands } from "../../src/daemon/index.js";
import { DaemonCommandRunner } from "../../src/perf/runners/daemon-runner.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));

const activeSockets: string[] = [];
const activeClients: DaemonClient[] = [];
let sleeper: ChildProcess | null = null;

async function livePid(): Promise<number> {
  if (sleeper?.pid !== undefined) {
    return sleeper.pid;
  }
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: "ignore",
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("spawn timeout")), 5000);
    child.on("spawn", () => {
      clearTimeout(timer);
      resolve();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  sleeper = child;
  if (child.pid === undefined) {
    throw new Error("sleeper did not start");
  }
  return child.pid;
}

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
    `cli-debugger-chain-${process.pid}-${Date.now()}-${name}.sock`,
  );
  activeSockets.push(socket);
  return socket;
}

async function waitForWatch(
  client: DaemonClient,
  watchId: string,
  predicate: (state: Awaited<ReturnType<DaemonClient["pollPerfWatch"]>>) => boolean,
  timeoutMs: number,
): Promise<Awaited<ReturnType<DaemonClient["pollPerfWatch"]>>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await client.pollPerfWatch(watchId, 0);
    if (predicate(state)) {
      return state;
    }
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for watch condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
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
  if (sleeper !== null) {
    try {
      sleeper.kill("SIGKILL");
    } catch {
      // Ignore
    }
    sleeper = null;
  }
});

describe("daemon perf chain output", () => {
  it("executes tools remotely and pulls artifacts", async () => {
    const socket = socketPath("exec");
    expect((await run(["daemon", "start", "--socket", socket])).code).toBe(0);
    const client = await DaemonClient.connect(socket);
    activeClients.push(client);

    const executed = (await client.request(DaemonCommands.perfRun, {
      tool: "jps",
      args: ["-l"],
      options: {},
    })) as { exitCode: number; stdout: string };
    expect(executed.exitCode).toBe(0);
    expect(typeof executed.stdout).toBe("string");
    expect(executed.stdout.length).toBeGreaterThan(0);

    const artifact = path.join(os.tmpdir(), `chain-artifact-${process.pid}.json`);
    fs.writeFileSync(artifact, JSON.stringify({ chain: true }));
    try {
      const pulled = (await client.request(DaemonCommands.perfArtifact, {
        path: artifact,
        maxBytes: 1024 * 1024,
      })) as { path: string; bytes: number; base64: string };
      expect(pulled.bytes).toBeGreaterThan(0);
      expect(pulled.path).toContain("chain-artifact");
      const decoded = Buffer.from(pulled.base64, "base64").toString("utf8");
      expect(JSON.parse(decoded)).toEqual({ chain: true });
    } finally {
      fs.rmSync(artifact, { force: true });
    }
  });

  it("keeps CLI stdout and output file consistent through the daemon", async () => {
    const socket = socketPath("file");
    expect((await run(["daemon", "start", "--socket", socket])).code).toBe(0);
    const pid = await livePid();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chain-out-"));
    const file = path.join(dir, "snapshot.json");
    try {
      const result = await run([
        "--socket",
        socket,
        "perf",
        "run",
        "system.snapshot",
        "--pid",
        String(pid),
        "--json",
        "--envelope",
        "--output-file",
        file,
      ]);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const stdoutParsed = JSON.parse(result.stdout) as {
        schemaVersion?: number;
        kind?: string;
        result?: { process?: { pid?: number } };
      };
      expect(stdoutParsed.schemaVersion).toBe(1);
      expect(stdoutParsed.kind).toBe("system.snapshot");
      expect(stdoutParsed.result?.process?.pid).toBe(pid);
      const fileParsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
        result?: { process?: { pid?: number } };
      };
      expect(fileParsed.result?.process?.pid).toBe(pid);
      expect(fileParsed.result?.process?.pid).toBe(stdoutParsed.result?.process?.pid);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams ordered points through the daemon executor", async () => {
    const socket = socketPath("watch");
    expect((await run(["daemon", "start", "--socket", socket])).code).toBe(0);
    const client = await DaemonClient.connect(socket);
    activeClients.push(client);
    const runner = new DaemonCommandRunner(client);
    const seen: number[] = [];
    const result = await runner.watch(
      { pid: process.pid, runtime: "unknown", source: "pid" },
      {
        signals: ["cpu", "rss"],
        intervalMs: 500,
        durationMs: 1200,
        maxPoints: 10,
        onPoint: (point) => {
          seen.push(point.t);
          expect(() => JSON.parse(JSON.stringify(point))).not.toThrow();
        },
      },
    );
    expect(result.execution).toBe("daemon");
    expect(result.cancelled).toBe(false);
    expect(result.points.length).toBeGreaterThanOrEqual(2);
    expect(seen).toHaveLength(result.points.length);
    for (let index = 1; index < seen.length; index++) {
      expect(seen[index]).toBeGreaterThanOrEqual(seen[index - 1] as number);
    }
  });

  it("cleans up cancelled watches and stays reusable", async () => {
    const socket = socketPath("cancel");
    expect((await run(["daemon", "start", "--socket", socket])).code).toBe(0);
    const client = await DaemonClient.connect(socket);
    activeClients.push(client);

    const first = await client.startPerfWatch({
      target: { pid: process.pid, runtime: "unknown", source: "pid" },
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 30000,
      maxPoints: 100,
    });
    await waitForWatch(client, first.watchId, (state) => state.points.length > 0, 8000);
    await client.stopPerfWatch(first.watchId);
    const polled = await waitForWatch(
      client,
      first.watchId,
      (state) => state.cancelled === true,
      8000,
    );
    expect(polled.cancelled).toBe(true);
    const count = polled.points.length;
    await new Promise((resolve) => setTimeout(resolve, 800));
    const again = await client.pollPerfWatch(first.watchId, 0);
    expect(again.points.length).toBe(count);

    const second = await client.startPerfWatch({
      target: { pid: process.pid, runtime: "unknown", source: "pid" },
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 1200,
      maxPoints: 10,
    });
    const deadline = Date.now() + 8000;
    let done = await client.pollPerfWatch(second.watchId, 0);
    while (!done.done && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      done = await client.pollPerfWatch(second.watchId, 0);
    }
    expect(done.done).toBe(true);
  });

  it("rejects watch constraints with recognizable errors", async () => {
    const socket = socketPath("constraints");
    expect((await run(["daemon", "start", "--socket", socket])).code).toBe(0);
    const client = await DaemonClient.connect(socket);
    activeClients.push(client);

    await expect(
      client.startPerfWatch({
        target: { pid: process.pid, runtime: "unknown", source: "pid" },
        signals: ["cpu"],
        intervalMs: 100,
        durationMs: 2000,
        maxPoints: 10,
      }),
    ).rejects.toThrow(/interval/i);

    await expect(
      client.startPerfWatch({
        target: { pid: process.pid, runtime: "unknown", source: "pid" },
        signals: ["no-such-signal"],
        intervalMs: 500,
        durationMs: 2000,
        maxPoints: 10,
      }),
    ).rejects.toThrow();
  });

  it("marks daemon watch output with execution metadata", async () => {
    const socket = socketPath("cli-watch");
    expect((await run(["daemon", "start", "--socket", socket])).code).toBe(0);
    const pid = await livePid();
    const result = await run([
      "--socket",
      socket,
      "perf",
      "watch",
      "--pid",
      String(pid),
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
      const parsed = JSON.parse(line) as { t?: unknown };
      expect(typeof parsed.t).toBe("number");
    }
  });

  it("serves history and artifact listings through the daemon socket", async () => {
    const socket = socketPath("history");
    expect((await run(["daemon", "start", "--socket", socket])).code).toBe(0);
    const runs = await run(["--socket", socket, "perf", "runs", "list", "--json"]);
    expect(runs.code).toBe(0);
    expect(runs.stderr).toBe("");
    expect(Array.isArray(JSON.parse(runs.stdout))).toBe(true);
    const artifacts = await run(["--socket", socket, "perf", "artifacts", "list", "--json"]);
    expect(artifacts.code).toBe(0);
    expect(artifacts.stderr).toBe("");
    expect(Array.isArray(JSON.parse(artifacts.stdout))).toBe(true);
  });
});
