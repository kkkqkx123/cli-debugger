#!/usr/bin/env node

/**
 * Standalone daemon entry point
 *
 * Long-running process hosting the DaemonServer. Spawned detached by
 * `dap daemon start`; exits when the daemon is shut down via IPC
 * (`dap daemon stop`) or receives SIGTERM/SIGINT.
 */

import process from "node:process";
import "../protocol/index.js";
import { DaemonServer } from "./server.js";
import { resolveSocketPath } from "../ipc/index.js";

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

// ─── Startup ─────────────────────────────────────────────────────────────────

const server = new DaemonServer({
  socketPath,
  idleTimeoutMs,
  onStopped: () => {
    process.exit(0);
  },
});

process.on("uncaughtException", (err) => {
  process.stderr.write(
    `cli-debugger daemon uncaught exception: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  void server.stop();
});
process.on("unhandledRejection", (reason) => {
  process.stderr.write(
    `cli-debugger daemon unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}\n`,
  );
  void server.stop();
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
    process.stderr.write(
      `Failed to start cli-debugger daemon: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
