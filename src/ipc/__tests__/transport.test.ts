/**
 * Tests for IPC transport (length-prefixed JSON framing over Unix socket / named pipe)
 */

import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import net from "node:net";
import {
  frameEncode,
  frameDecoder,
  defaultSocketDir,
  resolveSocketPath,
  createIpcServer,
  createIpcConnection,
} from "../transport.js";
import type { IpcServerHandle } from "../transport.js";

const createdServers: IpcServerHandle[] = [];

afterEach(async () => {
  for (const s of createdServers.splice(0)) {
    await s.close().catch(() => {});
  }
});

function makeSocketPath(name: string): string {
  return resolveSocketPath(path.join(os.tmpdir(), `cli-debugger-test-${name}-${process.pid}`));
}

function socketDirCleanup(serverPath: string): void {
  if (os.platform() !== "win32" && serverPath.startsWith(os.tmpdir())) {
    try {
      fs.unlinkSync(serverPath);
    } catch {
      // Ignore
    }
  }
}

describe("frameEncode / frameDecoder", () => {
  it("should encode and decode a small object", () => {
    const frame = frameEncode({ hello: "world", n: 42 });
    const decode = frameDecoder();
    const msgs = decode(frame);
    expect(msgs).toEqual([{ hello: "world", n: 42 }]);
  });

  it("should decode multiple frames in one chunk", () => {
    const chunk = Buffer.concat([
      frameEncode({ id: 1 }),
      frameEncode({ id: 2 }),
      frameEncode({ id: 3 }),
    ]);
    const decode = frameDecoder();
    const msgs = decode(chunk);
    expect(msgs).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it("should decode a frame split across chunks", () => {
    const frame = frameEncode({ big: "payload".repeat(100) });
    const decode = frameDecoder();
    const first = decode(frame.subarray(0, 10));
    expect(first).toEqual([]);
    const second = decode(frame.subarray(10));
    expect(second).toHaveLength(1);
    expect(second[0]).toEqual({ big: "payload".repeat(100) });
  });

  it("should handle unicode payloads", () => {
    const frame = frameEncode({ text: "调试器-daemon-🚀" });
    const decode = frameDecoder();
    expect(decode(frame)).toEqual([{ text: "调试器-daemon-🚀" }]);
  });
});

describe("resolveSocketPath", () => {
  it("should return named pipe path on Windows-style raw input", () => {
    if (os.platform() === "win32") {
      expect(resolveSocketPath()).toMatch(/^\\\\\.\\pipe\\/);
    } else {
      expect(resolveSocketPath("\\\\.\\pipe\\foo")).toBe("\\\\.\\pipe\\foo");
    }
  });

  it("should expand relative names to the default socket directory", () => {
    const p = resolveSocketPath("my-daemon");
    expect(p).toContain("my-daemon");
    if (os.platform() === "win32" || p.startsWith("\\\\.\\pipe\\")) {
      expect(p.startsWith("\\\\.\\pipe\\")).toBe(true);
    } else {
      expect(p).toBe(path.join(defaultSocketDir(), "my-daemon"));
    }
  });

  it("should honor CLI_DEBUGGER_SOCK environment variable", () => {
    const custom = path.join(os.tmpdir(), "custom-sock-test");
    process.env["CLI_DEBUGGER_SOCK"] = custom;
    expect(resolveSocketPath()).toBe(custom);
    delete process.env["CLI_DEBUGGER_SOCK"];
  });

  it("should produce a default path when no argument given", () => {
    const p = resolveSocketPath();
    expect(p.length).toBeGreaterThan(0);
    expect(p).toContain("cli-debugger");
  });
});

describe("IPC server / connection roundtrip", () => {
  it("should echo a message between client and server over a real socket", async () => {
    const serverPath = makeSocketPath("echo");
    const received: unknown[] = [];
    const server = await createIpcServer(serverPath, (conn) => {
      conn.onData((msg) => {
        received.push(msg);
        conn.send({ echo: msg, ok: true });
      });
    });
    createdServers.push(server);

    const client = await createIpcConnection(serverPath);
    const responses: unknown[] = [];
    const done = new Promise<void>((resolve) => {
      client.onData((msg) => {
        responses.push(msg);
        resolve();
      });
    });

    client.send({ hello: "daemon" });
    await done;

    expect(received).toEqual([{ hello: "daemon" }]);
    expect(responses).toEqual([{ echo: { hello: "daemon" }, ok: true }]);
    client.close();
    socketDirCleanup(serverPath);
  });

  it("should support multiple sequential messages on one connection", async () => {
    const serverPath = makeSocketPath("multi");
    const received: unknown[] = [];
    const server = await createIpcServer(serverPath, (conn) => {
      conn.onData((msg) => {
        received.push(msg);
        conn.send({ seq: (msg as { seq?: number }).seq });
      });
    });
    createdServers.push(server);

    const client = await createIpcConnection(serverPath);
    const responses: unknown[] = [];
    const done = new Promise<void>((resolve) => {
      client.onData((msg) => {
        responses.push(msg);
        if (responses.length === 3) resolve();
      });
    });

    client.send({ seq: 1 });
    client.send({ seq: 2 });
    client.send({ seq: 3 });
    await done;

    expect(received).toEqual([{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
    expect(responses.map((r) => (r as { seq: number }).seq)).toEqual([1, 2, 3]);
    client.close();
    socketDirCleanup(serverPath);
  });

  it("should transfer a 1MB payload", async () => {
    const serverPath = makeSocketPath("big");
    const bigPayload = "x".repeat(1024 * 1024);
    const server = await createIpcServer(serverPath, (conn) => {
      conn.onData((msg) => {
        conn.send({ size: (msg as { data: string }).data.length });
      });
    });
    createdServers.push(server);

    const client = await createIpcConnection(serverPath);
    const result = await new Promise<unknown>((resolve) => {
      client.onData((msg) => resolve(msg));
      client.send({ data: bigPayload });
    });

    expect(result).toEqual({ size: 1024 * 1024 });
    client.close();
    socketDirCleanup(serverPath);
  });

  it("should report registered connections", async () => {
    const serverPath = makeSocketPath("conns");
    const server = await createIpcServer(serverPath, () => {});
    createdServers.push(server);
    expect(server.connections()).toHaveLength(0);

    const client = await createIpcConnection(serverPath);
    await new Promise((r) => setTimeout(r, 50));
    expect(server.connections()).toHaveLength(1);
    client.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(server.connections()).toHaveLength(0);
    socketDirCleanup(serverPath);
  });

  it("should create the socket with owner-only permissions (POSIX)", async () => {
    if (os.platform() === "win32") return;
    const serverPath = makeSocketPath("perms");
    const server = await createIpcServer(serverPath, () => {});
    createdServers.push(server);
    expect(fs.statSync(serverPath).mode & 0o777).toBe(0o600);
    socketDirCleanup(serverPath);
  });

  it("should reject a regular file at the socket path", async () => {
    if (os.platform() === "win32") return;
    const serverPath = makeSocketPath("not-socket");
    fs.writeFileSync(serverPath, "stale-content");

    await expect(createIpcServer(serverPath, () => {})).rejects.toThrow(/not a socket/);
    socketDirCleanup(serverPath);
  });

  it("should remove a stale socket file before listening (POSIX)", async () => {
    if (os.platform() === "win32") return;
    const serverPath = makeSocketPath("stale");
    const stale = net.createServer();
    await new Promise<void>((resolve, reject) => {
      stale.once("error", reject);
      stale.listen(serverPath, () => resolve());
    });
    await new Promise<void>((resolve) => stale.close(() => resolve()));
    if (fs.existsSync(serverPath)) {
      expect(fs.lstatSync(serverPath).isSocket()).toBe(true);
    }

    const server = await createIpcServer(serverPath, () => {});
    createdServers.push(server);

    const client = await createIpcConnection(serverPath);
    client.close();
    socketDirCleanup(serverPath);
  });

  it("should refuse to listen when the endpoint already has a live listener", async () => {
    if (os.platform() === "win32") return;
    const serverPath = makeSocketPath("busy");
    const first = await createIpcServer(serverPath, (conn) => {
      conn.onData((msg) => conn.send({ pong: msg }));
    });
    createdServers.push(first);

    await expect(createIpcServer(serverPath, () => {})).rejects.toThrow(/already in use/);

    // The original listener must keep working
    const client = await createIpcConnection(serverPath);
    const done = new Promise<void>((resolve) => client.onData(() => resolve()));
    client.send({ probe: true });
    await done;
    client.close();
    socketDirCleanup(serverPath);
  });

  it("should notify onClose when the peer closes the connection", async () => {
    const serverPath = makeSocketPath("close-notify");
    let serverSideClosed = false;
    const server = await createIpcServer(serverPath, (conn) => {
      conn.onClose(() => {
        serverSideClosed = true;
      });
    });
    createdServers.push(server);

    const client = await createIpcConnection(serverPath);
    const closed = new Promise<void>((resolve) => client.onClose(resolve));
    client.close();
    await closed;

    await new Promise((r) => setTimeout(r, 50));
    expect(serverSideClosed).toBe(true);
    socketDirCleanup(serverPath);
  });
});
