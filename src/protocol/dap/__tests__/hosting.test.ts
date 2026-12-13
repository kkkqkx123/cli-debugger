/**
 * DAP adapter hosting tests
 *
 * Exercises the hostingFromDebugConfig parser and the real spawn/port
 * lifecycle with a small Node TCP stub adapter.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hostingFromDebugConfig,
  startHostedAdapter,
  stopHostedAdapter,
  type HostedAdapterHandle,
} from "../hosting.js";
import type { DebugConfig } from "../../../types/config.js";

const handles: HostedAdapterHandle[] = [];
const dirs: string[] = [];

function tempConfig(extra: Record<string, unknown>): DebugConfig {
  return {
    protocol: "dotnet",
    host: "127.0.0.1",
    port: 4711,
    timeout: 30000,
    ...extra,
  } as DebugConfig;
}

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await stopHostedAdapter(handle);
  }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const STUB_SERVER = [
  "const net = require('net');",
  "net.createServer((socket) => { socket.on('data', () => socket.write('ok')); })",
  "  .listen(Number(process.argv[2]), '127.0.0.1');",
].join("\n");

const STUB_SERVER_ENV_PORT = [
  "const net = require('net');",
  "net.createServer(() => {})",
  "  .listen(Number(process.env.ADAPTER_PORT), '127.0.0.1');",
].join("\n");

const STUB_SERVER_CHATTY = [
  "const net = require('net');",
  "const chunk = 'x'.repeat(64 * 1024);",
  "for (let i = 0; i < 32; i++) process.stdout.write(chunk);",
  "net.createServer(() => {})",
  "  .listen(Number(process.argv[2]), '127.0.0.1');",
].join("\n");

const STUB_SERVER_DAP = [
  "const net = require('net');",
  "net.createServer((socket) => {",
  "  let buf = Buffer.alloc(0);",
  "  socket.on('data', (d) => {",
  "    buf = Buffer.concat([buf, d]);",
  "    const s = buf.indexOf('\\r\\n\\r\\n');",
  "    if (s < 0) return;",
  "    const m = buf.slice(0, s).toString().match(/Content-Length: (\\d+)/);",
  "    if (!m) return;",
  "    const len = Number(m[1]);",
  "    if (buf.length < s + 4 + len) return;",
  "    buf = buf.slice(s + 4 + len);",
  "    const reply = JSON.stringify({ seq: 1, type: 'response', request_seq: 1, command: 'initialize', success: true });",
  "    socket.write(`Content-Length: ${Buffer.byteLength(reply)}\\r\\n\\r\\n${reply}`);",
  "  });",
  "}).listen(Number(process.argv[2]), '127.0.0.1');",
].join("\n");

// TCP server that accepts connections but never speaks DAP.
const STUB_SERVER_NOT_DAP = [
  "const net = require('net');",
  "net.createServer((socket) => { socket.on('data', () => undefined); })",
  "  .listen(Number(process.argv[2]), '127.0.0.1');",
].join("\n");

describe("hostingFromDebugConfig", () => {
  it("returns undefined without adapterHosting", () => {
    expect(hostingFromDebugConfig(tempConfig({}))).toBeUndefined();
  });

  it("parses command, port, env (stringified) and waitFor", () => {
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["node", "adapter.js", "--port", "{port}"],
          port: 5555,
          env: { RUBY_DEBUG_OPEN: "1", IGNORED: 42 },
          waitFor: 20000,
        },
      }),
    );
    expect(hosting).toMatchObject({
      command: ["node", "adapter.js", "--port", "{port}"],
      port: 5555,
      env: { RUBY_DEBUG_OPEN: "1", IGNORED: "42" },
      waitFor: 20000,
    });
  });

  it("stringifies non-string env values instead of dropping them", () => {
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["adapter"],
          env: { PORT: 4711, VERBOSE: true, NAME: "dap", EMPTY: null },
        },
      }),
    );
    expect(hosting?.env).toEqual({ PORT: "4711", VERBOSE: "true", NAME: "dap" });
  });

  it("falls back to config.port and the default waitFor", () => {
    const hosting = hostingFromDebugConfig(
      tempConfig({ adapterHosting: { command: ["adapter"] } }),
    );
    expect(hosting?.port).toBe(4711);
    expect(hosting?.waitFor).toBe(10000);
    expect(hosting?.probeTimeoutMs).toBeUndefined();
    expect(hosting?.pollIntervalMs).toBeUndefined();
  });

  it("parses probe and polling overrides", () => {
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["adapter"],
          probeTimeoutMs: 250,
          pollIntervalMs: 50,
        },
      }),
    );
    expect(hosting?.probeTimeoutMs).toBe(250);
    expect(hosting?.pollIntervalMs).toBe(50);
  });

  it("ignores non-positive probe and polling overrides", () => {
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["adapter"],
          probeTimeoutMs: 0,
          pollIntervalMs: -5,
        },
      }),
    );
    expect(hosting?.probeTimeoutMs).toBeUndefined();
    expect(hosting?.pollIntervalMs).toBeUndefined();
  });

  it("defaults to probing and preserves an explicit probe: false", () => {
    expect(
      hostingFromDebugConfig(tempConfig({ adapterHosting: { command: ["adapter"] } }))?.probe,
    ).toBeUndefined();
    expect(
      hostingFromDebugConfig(
        tempConfig({ adapterHosting: { command: ["adapter"], probe: true } }),
      )?.probe,
    ).toBeUndefined();
    expect(
      hostingFromDebugConfig(
        tempConfig({ adapterHosting: { command: ["adapter"], probe: false } }),
      )?.probe,
    ).toBe(false);
  });

  it("rejects malformed adapterHosting shapes", () => {
    expect(() => hostingFromDebugConfig(tempConfig({ adapterHosting: "nope" }))).toThrow();
    expect(() => hostingFromDebugConfig(tempConfig({ adapterHosting: {} }))).toThrow();
    expect(() =>
      hostingFromDebugConfig(tempConfig({ adapterHosting: { command: [] } })),
    ).toThrow();
    expect(() =>
      hostingFromDebugConfig(tempConfig({ adapterHosting: { command: ["a", 1] } })),
    ).toThrow();
  });
});

describe("startHostedAdapter", () => {
  it("spawns a stub adapter, waits for the port and stops it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    const serverFile = join(dir, "stub-server.js");
    await writeFile(serverFile, STUB_SERVER, "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: { command: ["node", serverFile, "{port}"], waitFor: 5000 },
      }),
    );
    expect(hosting).toBeDefined();
    const handle = await startHostedAdapter(hosting!, { adapterName: "stub" });
    handles.push(handle);
    expect(handle.child.exitCode).toBeNull();
    expect(handle.port).toBe(4711);
    await handle.stop();
    // Signal-terminated children report signalCode instead of exitCode.
    expect(handle.child.exitCode !== null || handle.child.signalCode !== null).toBe(true);
  });

  it("replaces {port} tokens in the command line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    const serverFile = join(dir, "stub-server.js");
    await writeFile(serverFile, STUB_SERVER, "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: { command: ["node", serverFile, "{port}"], port: 4999, waitFor: 5000 },
      }),
    );
    const handle = await startHostedAdapter(hosting!);
    handles.push(handle);
    expect(handle.port).toBe(4999);
  });

  it("returns immediately without probing when probe is false", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    // A process that stays alive but never opens any port: with the
    // default probe the deadline would fail this, while probe: false
    // hands the handle over after one stable poll interval.
    const serverFile = join(dir, "stub-idle.js");
    await writeFile(serverFile, "setInterval(() => undefined, 50);", "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["node", serverFile],
          port: 4998,
          waitFor: 3000,
          pollIntervalMs: 50,
          probe: false,
        },
      }),
    );
    const handle = await startHostedAdapter(hosting!);
    handles.push(handle);
    expect(handle.child.exitCode).toBeNull();
    expect(handle.child.killed).toBe(false);
  });

  it("fails at the deadline when probing is enabled and the port never opens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    const serverFile = join(dir, "stub-idle.js");
    await writeFile(serverFile, "setInterval(() => undefined, 50);", "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: { command: ["node", serverFile], port: 4998, waitFor: 700 },
      }),
    );
    await expect(startHostedAdapter(hosting!)).rejects.toMatchObject({
      type: "connection",
    });
  });

  it("replaces {port} tokens in env values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    const serverFile = join(dir, "stub-server-env.js");
    await writeFile(serverFile, STUB_SERVER_ENV_PORT, "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["node", serverFile],
          port: 4999,
          env: { ADAPTER_PORT: "{port}" },
          waitFor: 5000,
        },
      }),
    );
    // The stub only opens a port when the env token was replaced with 4999.
    const handle = await startHostedAdapter(hosting!);
    handles.push(handle);
    expect(handle.port).toBe(4999);
  });

  it("drains adapter stdout without blocking startup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    const serverFile = join(dir, "stub-server-chatty.js");
    await writeFile(serverFile, STUB_SERVER_CHATTY, "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: { command: ["node", serverFile, "{port}"], waitFor: 5000 },
      }),
    );
    // 2MB of stdout must not prevent the adapter from serving its port.
    const handle = await startHostedAdapter(hosting!, { adapterName: "chatty" });
    handles.push(handle);
    expect(handle.child.exitCode).toBeNull();
  });

  it("raises ConnectionFailed with the real cause when the adapter cannot spawn", async () => {
    const started = Date.now();
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["/nonexistent/dap-adapter-xyz", "--port", "{port}"],
          waitFor: 8000,
        },
      }),
    );
    await expect(startHostedAdapter(hosting!, { adapterName: "stub" })).rejects.toMatchObject({
      type: "connection",
      message: expect.stringContaining("failed to spawn"),
    });
    // ENOENT must fail fast, not burn the whole waitFor deadline.
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it("raises ConnectionFailed when the adapter exits early", async () => {
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: { command: ["node", "-e", "process.exit(2)"], waitFor: 5000 },
      }),
    );
    await expect(startHostedAdapter(hosting!, { adapterName: "stub" })).rejects.toMatchObject({
      type: "connection",
      message: expect.stringContaining("exited early"),
    });
  });

  it("raises ConnectionFailed when the port never opens", async () => {
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["node", "-e", "setInterval(() => {}, 1000)"],
          waitFor: 700,
        },
      }),
    );
    await expect(startHostedAdapter(hosting!, { adapterName: "stub" })).rejects.toMatchObject({
      type: "connection",
    });
  });

  it("notifies exit handlers when the adapter is stopped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    const serverFile = join(dir, "stub-server.js");
    await writeFile(serverFile, STUB_SERVER, "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: { command: ["node", serverFile, "{port}"], waitFor: 5000 },
      }),
    );
    const handle = await startHostedAdapter(hosting!, { adapterName: "stub" });
    let exitSeen = false;
    let exitSignal: string | null = null;
    handle.onExit((code, signal) => {
      exitSeen = true;
      exitSignal = signal;
      expect(code === null || typeof code === "number").toBe(true);
    });
    await handle.stop();
    // Allow the registered exit listener to dispatch.
    await new Promise((resolve) => setImmediate(resolve));
    expect(exitSeen).toBe(true);
    // SIGTERM-terminated adapters report the signal, not an exit code.
    expect(exitSignal !== null || handle.child.exitCode !== null).toBe(true);
  });

  it("respects a custom probe timeout and polling interval", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    const serverFile = join(dir, "stub-server.js");
    await writeFile(serverFile, STUB_SERVER, "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["node", serverFile, "{port}"],
          waitFor: 5000,
          probeTimeoutMs: 200,
          pollIntervalMs: 40,
        },
      }),
    );
    const handle = await startHostedAdapter(hosting!, { adapterName: "stub" });
    handles.push(handle);
    expect(handle.child.exitCode).toBeNull();
  });

  it("passes the handshake check against a real DAP stub", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    const serverFile = join(dir, "stub-server-dap.js");
    await writeFile(serverFile, STUB_SERVER_DAP, "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["node", serverFile, "{port}"],
          waitFor: 5000,
          verifyHandshake: true,
        },
      }),
    );
    expect(hosting?.verifyHandshake).toBe(true);
    const handle = await startHostedAdapter(hosting!, { adapterName: "dap-stub" });
    handles.push(handle);
    expect(handle.child.exitCode).toBeNull();
  });

  it("keeps polling when the port does not speak DAP and fails at the deadline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    const serverFile = join(dir, "stub-server-not-dap.js");
    await writeFile(serverFile, STUB_SERVER_NOT_DAP, "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: {
          command: ["node", serverFile, "{port}"],
          waitFor: 1500,
          probeTimeoutMs: 150,
          pollIntervalMs: 50,
          verifyHandshake: true,
        },
      }),
    );
    // The port accepts TCP connections but never answers the initialize
    // probe: the hosted start must fail instead of returning a handle.
    await expect(startHostedAdapter(hosting!, { adapterName: "not-dap" })).rejects.toMatchObject({
      type: "connection",
    });
  });

  it("does not verify the handshake by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dap-hosting-"));
    dirs.push(dir);
    const serverFile = join(dir, "stub-server-not-dap.js");
    await writeFile(serverFile, STUB_SERVER_NOT_DAP, "utf8");
    const hosting = hostingFromDebugConfig(
      tempConfig({
        adapterHosting: { command: ["node", serverFile, "{port}"], waitFor: 3000 },
      }),
    );
    // Default opt-out: the port binding alone is enough.
    const handle = await startHostedAdapter(hosting!, { adapterName: "stub" });
    handles.push(handle);
    expect(handle.child.exitCode).toBeNull();
  });
});
