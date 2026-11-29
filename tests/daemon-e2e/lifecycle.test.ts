/**
 * Process-level daemon CLI tests
 *
 * These tests run the built dist/cli entry point and therefore require
 * `npm run build` first (the test:daemon-e2e script does this).
 */

import { describe, it, expect, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

const activeSockets: string[] = [];

async function run(args: string[]): Promise<RunResult> {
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
    `cli-debugger-e2e-${process.pid}-${Date.now()}-${name}.sock`,
  );
  activeSockets.push(socket);
  return socket;
}

async function cleanup(): Promise<void> {
  for (const socket of activeSockets.splice(0)) {
    await run(["daemon", "stop", "--socket", socket]).catch(() => undefined);
    fs.rmSync(socket, { force: true });
    fs.rmSync(`${socket}.token`, { force: true });
  }
}

afterEach(cleanup);

describe("daemon CLI e2e", () => {
  it("starts, reports status and stops with token lifecycle", async () => {
    const socket = socketPath("lifecycle");
    const start = await run(["daemon", "start", "--socket", socket]);
    expect(start.code).toBe(0);
    expect(start.stdout).toContain("Daemon started");

    const tokenPath = `${socket}.token`;
    expect(fs.existsSync(tokenPath)).toBe(true);
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);

    const status = await run(["daemon", "status", "--socket", socket]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("running");

    const stop = await run(["daemon", "stop", "--socket", socket]);
    expect(stop.code).toBe(0);
    expect(fs.existsSync(tokenPath)).toBe(false);
  });

  it("rejects requests without the token file", async () => {
    const socket = socketPath("auth");
    const start = await run(["daemon", "start", "--socket", socket]);
    expect(start.code).toBe(0);
    const tokenPath = `${socket}.token`;
    const token = fs.readFileSync(tokenPath, "utf8");
    fs.rmSync(tokenPath, { force: true });

    const status = await run(["daemon", "status", "--socket", socket]);
    expect(status.code).not.toBe(0);
    expect(status.stdout).toContain("authentication");

    fs.writeFileSync(tokenPath, token, { mode: 0o600 });
    const stop = await run(["daemon", "stop", "--socket", socket]);
    expect(stop.code).toBe(0);
  });

  it("auto-starts a daemon", async () => {
    const socket = socketPath("auto");
    const sessions = await run([
      "--auto-start",
      "--socket",
      socket,
      "sessions",
    ]);
    expect(sessions.code).toBe(0);
    expect(sessions.stdout).toContain("No active sessions");

    const stop = await run(["daemon", "stop", "--socket", socket]);
    expect(stop.code).toBe(0);
  });

  it("isolates project-scoped daemons", async () => {
    const project = `e2e-${process.pid}-${Date.now()}`;
    const start = await run(["--project", project, "daemon", "start"]);
    expect(start.code).toBe(0);
    expect(start.stdout).toContain(`cli-debugger-${project}`);

    const status = await run(["--project", project, "daemon", "status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(`cli-debugger-${project}`);

    const stop = await run(["--project", project, "daemon", "stop"]);
    expect(stop.code).toBe(0);
  });

  it("returns non-zero when stopping an unknown session", async () => {
    const socket = socketPath("missing");
    expect((await run(["daemon", "start", "--socket", socket])).code).toBe(0);

    const missing = await run(["stop", "session_missing", "--socket", socket]);
    expect(missing.code).not.toBe(0);

    const stop = await run(["daemon", "stop", "--socket", socket]);
    expect(stop.code).toBe(0);
  });

  it("starts without a token file when --no-auth is passed", async () => {
    const socket = socketPath("noauth");
    const start = await run(["daemon", "start", "--socket", socket, "--no-auth"]);
    expect(start.code).toBe(0);
    expect(start.stdout).toContain("--no-auth");
    expect(fs.existsSync(`${socket}.token`)).toBe(false);

    const status = await run(["daemon", "status", "--socket", socket]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("running");

    const stop = await run(["daemon", "stop", "--socket", socket]);
    expect(stop.code).toBe(0);
  });

  it("fails the output command when no session exists", async () => {
    const socket = socketPath("output");
    expect((await run(["daemon", "start", "--socket", socket])).code).toBe(0);

    const missing = await run(["output", "--socket", socket]);
    expect(missing.code).not.toBe(0);
    expect(missing.stdout).toContain("No active debug session");

    const stop = await run(["daemon", "stop", "--socket", socket]);
    expect(stop.code).toBe(0);
  });
});