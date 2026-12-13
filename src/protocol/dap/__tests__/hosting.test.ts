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

describe("hostingFromDebugConfig", () => {
  it("returns undefined without adapterHosting", () => {
    expect(hostingFromDebugConfig(tempConfig({}))).toBeUndefined();
  });

  it("parses command, port, env and waitFor", () => {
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
      env: { RUBY_DEBUG_OPEN: "1" },
      waitFor: 20000,
    });
  });

  it("falls back to config.port and the default waitFor", () => {
    const hosting = hostingFromDebugConfig(
      tempConfig({ adapterHosting: { command: ["adapter"] } }),
    );
    expect(hosting?.port).toBe(4711);
    expect(hosting?.waitFor).toBe(10000);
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
});
