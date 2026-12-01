/**
 * Daemon perf IPC tests (Phase 4)
 *
 * Verifies daemon-side perfRun / perfArtifact over a real daemon socket
 * plus the built CLI `dap perf` command group.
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

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));

const activeSockets: string[] = [];
const activeClients: DaemonClient[] = [];

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(process.execPath, [CLI, ...args], {
      timeout: 20000,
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
    `cli-debugger-perf-${process.pid}-${Date.now()}-${name}.sock`,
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

describe("daemon perf IPC", () => {
  it("serves perfRun for registered tools", async () => {
    const socket = socketPath("run");
    const started = await run(["daemon", "start", "--socket", socket]);
    expect(started.code).toBe(0);
    const client = await DaemonClient.connect(socket);
    activeClients.push(client);
    const result = (await client.request(DaemonCommands.perfRun, {
      tool: "jps",
      args: ["-l"],
      options: {},
    })) as { exitCode: number; stdout: string };
    expect(result.exitCode).toBe(0);
    expect(typeof result.stdout).toBe("string");
  });

  it("serves perfArtifact for known artifact types", async () => {
    const socket = socketPath("artifact");
    const started = await run(["daemon", "start", "--socket", socket]);
    expect(started.code).toBe(0);
    const artifact = path.join(os.tmpdir(), `perf-artifact-${process.pid}.json`);
    fs.writeFileSync(artifact, JSON.stringify({ hello: "world" }));
    try {
      const client = await DaemonClient.connect(socket);
      activeClients.push(client);
      const pulled = (await client.request(DaemonCommands.perfArtifact, {
        path: artifact,
        maxBytes: 1024 * 1024,
      })) as { path: string; bytes: number; base64: string };
      expect(pulled.bytes).toBeGreaterThan(0);
      const decoded = Buffer.from(pulled.base64, "base64").toString("utf8");
      expect(JSON.parse(decoded)).toEqual({ hello: "world" });
    } finally {
      fs.rmSync(artifact, { force: true });
    }
  });

  it("rejects perfArtifact for unknown file types", async () => {
    const socket = socketPath("forbidden");
    const started = await run(["daemon", "start", "--socket", socket]);
    expect(started.code).toBe(0);
    const client = await DaemonClient.connect(socket);
    activeClients.push(client);
    await expect(
      client.request(DaemonCommands.perfArtifact, {
        path: "/etc/passwd",
        maxBytes: 1024,
      }),
    ).rejects.toThrow();
  });

  it("runs dap perf run system.snapshot against the current process", async () => {
    const result = await run(["perf", "run", "system.snapshot", "--pid", String(process.pid)]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("process");
  });
});
