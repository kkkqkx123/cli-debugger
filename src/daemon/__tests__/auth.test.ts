/**
 * Tests for daemon token authentication
 */

import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DaemonServer } from "../server.js";
import { DaemonClient, DaemonError } from "../client.js";
import { resolveTokenPath } from "../../ipc/index.js";

const servers: DaemonServer[] = [];
const sockets: string[] = [];
const tokenFiles: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop().catch(() => {});
  for (const socket of sockets.splice(0)) {
    fs.rmSync(socket, { force: true });
  }
  for (const token of tokenFiles.splice(0)) {
    fs.rmSync(token, { force: true });
  }
});

function fixture(): { socket: string; tokenFile: string; server: DaemonServer } {
  const socket = path.join(
    os.tmpdir(),
    `cli-debugger-auth-${process.pid}-${Date.now()}-${Math.random()}`,
  );
  const tokenFile = resolveTokenPath(socket);
  const server = new DaemonServer({ socketPath: socket, token: "correct-token" });
  servers.push(server);
  sockets.push(socket);
  tokenFiles.push(tokenFile);
  return { socket, tokenFile, server };
}

describe("daemon token authentication", () => {
  it("rejects a client with the wrong token", async () => {
    const { socket, tokenFile, server } = fixture();
    await server.start();
    fs.writeFileSync(tokenFile, "wrong-token", { mode: 0o600 });

    const error = await DaemonClient.connect(socket).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DaemonError);
    expect((error as DaemonError).code).toBe("unauthorized");
  });

  it("accepts a client with the token file", async () => {
    const { socket, tokenFile, server } = fixture();
    await server.start();
    fs.writeFileSync(tokenFile, "correct-token", { mode: 0o600 });

    const client = await DaemonClient.connect(socket);
    const pong = (await client.ping()) as { pid: number };
    expect(pong.pid).toBe(process.pid);
    client.close();
  });

  it("keeps unauthenticated test servers backward compatible", async () => {
    const socket = path.join(
      os.tmpdir(),
      `cli-debugger-noauth-${process.pid}-${Date.now()}-${Math.random()}`,
    );
    const server = new DaemonServer({ socketPath: socket });
    servers.push(server);
    sockets.push(socket);
    await server.start();

    const client = await DaemonClient.connect(socket);
    await expect(client.ping()).resolves.toBeTruthy();
    client.close();
  });
});
