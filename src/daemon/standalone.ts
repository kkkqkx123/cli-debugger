#!/usr/bin/env node

/**
 * Standalone daemon entry point
 *
 * Long-running process hosting the DaemonServer. Spawned detached by
 * `dap daemon start`; exits when the daemon is shut down via IPC
 * (`dap daemon stop`) or receives SIGTERM/SIGINT.
 */

import process from "node:process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import "../protocol/index.js";
import "../perf/daemon.js";
import { DaemonServer } from "./server.js";
import { resolveSocketPath, resolveTokenPath } from "../ipc/index.js";

// ─── Argument Parsing ────────────────────────────────────────────────────────

function parseSocketArg(args: string[]): string | undefined {
  const index = args.indexOf("--socket");
  if (index >= 0 && args[index + 1]) {
    return args[index + 1];
  }
  return undefined;
}

function parseNumberArg(args: string[], flag: string): number | undefined {
  const index = args.indexOf(flag);
  if (index >= 0 && args[index + 1]) {
    const value = Number(args[index + 1]);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  return undefined;
}

const args = process.argv.slice(2);
const socketPath = resolveSocketPath(parseSocketArg(args));
const idleTimeoutMs = parseNumberArg(args, "--idle-timeout");
const noAuth = args.includes("--no-auth");

// ─── Token ───────────────────────────────────────────────────────────────────

let tokenPath: string | null = null;
let token: string | undefined;
if (!noAuth) {
  tokenPath = resolveTokenPath(socketPath);
  token = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenPath, token, { mode: 0o600 });
  fs.chmodSync(tokenPath, 0o600);
}

function cleanupToken(): void {
  if (!tokenPath) return;
  try {
    fs.rmSync(tokenPath, { force: true });
  } catch {
    // Best-effort cleanup
  }
}

// ─── Startup ─────────────────────────────────────────────────────────────────

/** Exit code used when the daemon stops. Fatal errors exit non-zero. */
let exitCode = 0;

const server = new DaemonServer({
  socketPath,
  idleTimeoutMs,
  token,
  onStopped: () => {
    cleanupToken();
    process.exit(exitCode);
  },
});

process.on("uncaughtException", (err) => {
  exitCode = 1;
  process.stderr.write(
    `cli-debugger daemon uncaught exception: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  void server.stop().catch(() => process.exit(1));
});
process.on("unhandledRejection", (reason) => {
  exitCode = 1;
  process.stderr.write(
    `cli-debugger daemon unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}\n`,
  );
  void server.stop().catch(() => process.exit(1));
});

server
  .start()
  .then(({ socketPath: bound }) => {
    process.stderr.write(`cli-debugger daemon listening on ${bound}\n`);

    const graceful = (): void => {
      void server.stop();
    };
    process.on("SIGTERM", graceful);
    process.on("SIGINT", graceful);
  })
  .catch((err: unknown) => {
    cleanupToken();
    process.stderr.write(
      `Failed to start cli-debugger daemon: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
