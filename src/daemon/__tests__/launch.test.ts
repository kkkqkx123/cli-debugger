/**
 * Tests for launch spec construction and managed target lifecycle
 */

import { describe, it, expect, afterEach } from "vitest";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { DebugConfig } from "../../types/config.js";
import {
  LaunchError,
  ManagedTarget,
  buildLaunchSpec,
  launchTarget,
  tokenizeCommand,
  waitForPort,
} from "../launch.js";

const base = (overrides: Partial<DebugConfig> = {}): DebugConfig => ({
  protocol: "jdwp",
  host: "127.0.0.1",
  port: 5005,
  timeout: 2000,
  ...overrides,
});

const targets: ManagedTarget[] = [];

afterEach(async () => {
  for (const target of targets.splice(0)) await target.stop();
});

describe("tokenizeCommand", () => {
  it("handles quotes and escapes", () => {
    expect(tokenizeCommand(`python -m debugpy --listen "127.0.0.1:5678"`)).toEqual([
      "python",
      "-m",
      "debugpy",
      "--listen",
      "127.0.0.1:5678",
    ]);
    expect(tokenizeCommand(`cmd "a b" 'c d' e\\ f`)).toEqual([
      "cmd",
      "a b",
      "c d",
      "e f",
    ]);
  });
});

describe("buildLaunchSpec", () => {
  it("builds JDWP jar launches", () => {
    const spec = buildLaunchSpec(
      base({ program: "/tmp/app.jar", launchArgs: ["--flag"], javaPath: "java" }),
    );
    expect(spec?.command).toBe("java");
    expect(spec?.args[0]).toContain("jdwp=transport=dt_socket");
    expect(spec?.args).toContain("-jar");
    expect(spec?.args.at(-1)).toBe("--flag");
  });

  it("builds JDWP class launches", () => {
    const spec = buildLaunchSpec(
      base({ program: "/tmp/classes/Main.class", javaPath: "/opt/java" }),
    );
    expect(spec?.command).toBe("/opt/java");
    expect(spec?.args).toEqual([
      "-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:5005",
      "-cp",
      "/tmp/classes",
      "Main",
    ]);
  });

  it("builds DLV launches", () => {
    const spec = buildLaunchSpec(
      base({ protocol: "dlv", port: 2345, program: "./app", launchArgs: ["a"] }),
    );
    expect(spec?.command).toBe("dlv");
    expect(spec?.args).toContain("--headless");
    expect(spec?.args).toContain("--listen=127.0.0.1:2345");
    expect(spec?.args.slice(-3)).toEqual(["./app", "--", "a"]);
  });

  it("builds debugpy launches", () => {
    const spec = buildLaunchSpec(
      base({ protocol: "py-debug", port: 5678, program: "main.py" }),
    );
    expect(spec?.command).toBe("python3");
    expect(spec?.args).toEqual([
      "-m",
      "debugpy",
      "--listen",
      "127.0.0.1:5678",
      "--wait-for-client",
      "main.py",
    ]);
  });

  it("requires a launchCommand for js-debug", () => {
    expect(() =>
      buildLaunchSpec(base({ protocol: "js-debug", program: "app.js" })),
    ).toThrow(LaunchError);
  });

  it("uses a custom launchCommand with placeholders", () => {
    const spec = buildLaunchSpec(
      base({
        protocol: "js-debug",
        program: "app.js",
        launchCommand: "node adapter.js --host {host} --port {port} {args}",
        launchArgs: ["--inspect"],
      }),
    );
    expect(spec?.command).toBe("node");
    expect(spec?.args).toEqual([
      "adapter.js",
      "--host",
      "127.0.0.1",
      "--port",
      "5005",
      "--inspect",
    ]);
  });

  it("returns null for attach-only and LLDB sessions", () => {
    expect(buildLaunchSpec(base({ program: undefined }))).toBeNull();
    expect(buildLaunchSpec(base({ protocol: "lldb", program: "/bin/app" }))).toBeNull();
    expect(buildLaunchSpec(base({ program: "/tmp/app.jar", launch: false }))).toBeNull();
  });
});

describe("ManagedTarget / waitForPort", () => {
  it("waits for a listening port", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const target = new ManagedTarget({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
    });
    targets.push(target);
    await waitForPort("127.0.0.1", port, 2000, target);
    expect(target.exited).toBe(false);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("stops a managed child process", async () => {
    const target = new ManagedTarget({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
    });
    targets.push(target);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(target.exited).toBe(false);
    await target.stop();
    expect(target.exited).toBe(true);
  });

  it("reports target exit before the port opens", async () => {
    const target = new ManagedTarget({
      command: process.execPath,
      args: ["-e", "process.stderr.write('boom'); process.exit(3)"],
    });
    targets.push(target);
    const error = await waitForPort("127.0.0.1", 1, 2000, target).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as LaunchError).code).toBe("target_exited");
    expect((error as LaunchError).message).toContain("127.0.0.1:1");
  });

  it("returns null for attach-only protocols", async () => {
    expect(await launchTarget(base({ protocol: "unknown", program: "/bin/app" }))).toBeNull();
  });
});