#!/usr/bin/env node

/**
 * Standalone daemon entry point
 *
 * Long-running process hosting the DaemonServer. Spawned detached by
 * `dap daemon start`; exits when the daemon is shut down via IPC
 * (`dap daemon stop`) or receives SIGTERM/SIGINT.
 */

import process from "node:process";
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

const socketPath = resolveSocketPath(parseSocketArg(process.argv.slice(2)));

// ─── Startup ─────────────────────────────────────────────────────────────────

const server = new DaemonServer({
  socketPath,
  onStopped: () => {
    process.exit(0);
  },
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
