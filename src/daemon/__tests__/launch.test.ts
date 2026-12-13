/**
 * Tests for launch spec construction and managed target lifecycle
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { DebugConfig } from "../../types/config.js";
import {
  LaunchError,
  ManagedTarget,
  buildLaunchSpec,
  buildWatchdogSpec,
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

/**
 * A terminated but not-yet-reaped process still answers kill(pid, 0),
 * so treat both "gone" and zombie (/proc state "Z") as dead.
 */
async function isProcessDead(pid: number): Promise<boolean> {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const start = stat.lastIndexOf(") ") + 2;
    return stat.substring(start, start + 1) === "Z";
  } catch {
    return true;
  }
}

/** Poll until every pid is dead or the retry budget is exhausted */
async function waitForProcessesDead(pids: number[]): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    let allDead = true;
    for (const pid of pids) {
      if (!(await isProcessDead(pid))) {
        allDead = false;
        break;
      }
    }
    if (allDead) return true;
  }
  return false;
}

/** Spawn a managed target that records its own and its child's pid */
function groupProbeTarget(marker: string): ManagedTarget {
  return new ManagedTarget({
    command: process.execPath,
    args: [
      "-e",
      [
        `const fs = require("fs");`,
        `const { spawn } = require("child_process");`,
        `const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });`,
        `fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ child: process.pid, grand: child.pid }));`,
        `setInterval(()=>{},1000);`,
      ].join("\n"),
    ],
  });
}

/** Poll the marker file until the probe writes its pid pair */
async function readMarkerPids(
  marker: string,
): Promise<{ child: number; grand: number } | undefined> {
  let pids: { child: number; grand: number } | undefined;
  for (let i = 0; i < 40 && !pids; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      pids = JSON.parse(fs.readFileSync(marker, "utf8")) as {
        child: number;
        grand: number;
      };
    } catch {
      // Marker not written yet
    }
  }
  return pids;
}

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

  it("builds a managed node target spec for js-debug without requiring launchCommand", () => {
    const spec = buildLaunchSpec(base({ protocol: "js-debug", program: "app.js" }));
    expect(spec).not.toBeNull();
    expect(spec!.command).toBe(process.execPath);
    expect(spec!.args[0]).toContain("--inspect=");
    expect(spec!.args[1]).toBe("app.js");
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

  it("rejects managed launch for dotnet/ruby/php without a custom command", () => {
    for (const protocol of ["dotnet", "ruby", "php"]) {
      expect(() => buildLaunchSpec(base({ protocol, program: "app" })))
        .toThrowError(/does not manage local launch/);
      expect(() => buildLaunchSpec(base({ protocol })))
        .toThrowError(/does not manage local launch/);
    }
  });

  it("allows hosted adapters via adapterHosting for dotnet/ruby/php", () => {
    for (const protocol of ["dotnet", "ruby", "php"]) {
      const spec = buildLaunchSpec(base({
        protocol,
        program: "app",
        adapterHosting: { command: ["adapter", "--port", "{port}"] },
      }));
      // The DAP client owns the adapter lifecycle; no daemon target.
      expect(spec).toBeNull();
    }
  });

  it("rejects malformed adapterHosting sections at launch time", () => {
    expect(() => buildLaunchSpec(base({
      protocol: "dotnet",
      adapterHosting: { command: [] },
    }))).toThrowError(/adapterHosting.command/);
    expect(() => buildLaunchSpec(base({
      protocol: "ruby",
      adapterHosting: "nope",
    }))).toThrowError(/adapterHosting/);
  });

  it("allows custom launch commands and attach-only mode for dotnet/ruby/php", () => {
    for (const protocol of ["dotnet", "ruby", "php"]) {
      const custom = buildLaunchSpec(base({
        protocol,
        program: "app",
        launchCommand: "my-adapter --port {port}",
      }));
      expect(custom?.command).toBe("my-adapter");
      expect(buildLaunchSpec(base({ protocol, program: "app", launch: false }))).toBeNull();
    }
  });
});

describe("buildWatchdogSpec", () => {
  it("wraps the spec into a node reaper shim on POSIX", () => {
    if (process.platform === "win32") return;
    const spec = buildWatchdogSpec({
      command: "java",
      args: ["-jar", "app.jar"],
      cwd: "/tmp",
    });
    expect(spec?.command).toBe(process.execPath);
    expect(spec?.cwd).toBe("/tmp");
    expect(spec?.args[0]).toBe("-e");
    expect(spec?.args.at(-4)).toBe("--");
    expect(spec?.args.slice(-3)).toEqual(["java", "-jar", "app.jar"]);
  });

  it("returns null when the watchdog is disabled via env", () => {
    vi.stubEnv("CLI_DEBUGGER_NO_TARGET_WATCHDOG", "1");
    try {
      expect(buildWatchdogSpec({ command: "java", args: ["-jar", "app.jar"] })).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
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

  it("kills the whole target process group on stop", async () => {
    if (process.platform === "win32") return;
    const marker = path.join(
      os.tmpdir(),
      `cli-debugger-group-test-${process.pid}-${Date.now()}`,
    );
    const target = groupProbeTarget(marker);
    targets.push(target);
    const pids = await readMarkerPids(marker);
    expect(pids?.child).toBeGreaterThan(0);
    expect(pids?.grand).toBeGreaterThan(0);
    const targetPid = pids?.child ?? 0;
    const grandPid = pids?.grand ?? 0;
    expect(targetPid).toBeGreaterThan(0);
    expect(grandPid).toBeGreaterThan(0);
    await target.stop();
    expect(await waitForProcessesDead([targetPid, grandPid])).toBe(true);
    fs.rmSync(marker, { force: true });
  });

  it("reports the real target pid through the watchdog shim", async () => {
    if (process.platform === "win32") return;
    const target = new ManagedTarget({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
    });
    targets.push(target);
    let reported: number | undefined;
    for (let i = 0; i < 40 && reported === undefined; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      reported = target.targetPid;
    }
    expect(reported).toBeGreaterThan(0);
    expect(reported).not.toBe(target.pid);
    let alive = false;
    if (reported !== undefined) {
      try {
        process.kill(reported, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(true);
  });

  it("uses the child pid as target pid when the watchdog is disabled", async () => {
    vi.stubEnv("CLI_DEBUGGER_NO_TARGET_WATCHDOG", "1");
    try {
      const target = new ManagedTarget({
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
      });
      targets.push(target);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(target.pid).toBeGreaterThan(0);
      expect(target.targetPid).toBe(target.pid);
      await target.stop();
      expect(target.exited).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reaps the target tree when the shim is killed separately", async () => {
    if (process.platform === "win32") return;
    const marker = path.join(
      os.tmpdir(),
      `cli-debugger-shim-kill-test-${process.pid}-${Date.now()}`,
    );
    const target = groupProbeTarget(marker);
    targets.push(target);
    const pids = await readMarkerPids(marker);
    expect(pids?.child).toBeGreaterThan(0);
    expect(pids?.grand).toBeGreaterThan(0);
    const targetPid = pids?.child ?? 0;
    const grandPid = pids?.grand ?? 0;
    expect(targetPid).toBeGreaterThan(0);
    expect(grandPid).toBeGreaterThan(0);
    const shimPid = target.pid;
    expect(shimPid).toBeGreaterThan(0);
    // Kill only the shim. The daemon must notice the unexpected exit and
    // reap the orphaned process group by itself.
    if (shimPid) process.kill(shimPid, "SIGKILL");
    expect(await waitForProcessesDead([targetPid, grandPid])).toBe(true);
    expect(target.exited).toBe(true);
    fs.rmSync(marker, { force: true });
  });

  it("returns null for attach-only protocols", async () => {
    expect(await launchTarget(base({ protocol: "unknown", program: "/bin/app" }))).toBeNull();
  });

  it("captures target stdout and stderr as drained lines", async () => {
    const target = new ManagedTarget({
      command: process.execPath,
      args: [
        "-e",
        `console.log("out-a");\nconsole.error("err-a");\nconsole.log("out-b");`,
      ],
    });
    targets.push(target);
    let drained: Array<{ text: string; stream: string }> = [];
    for (let i = 0; i < 40 && drained.length < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      drained = drained.concat(target.drainOutput());
    }
    expect(drained.map((l) => `${l.stream}:${l.text}`)).toContain("stdout:out-a");
    expect(drained.map((l) => `${l.stream}:${l.text}`)).toContain("stderr:err-a");
    expect(drained.map((l) => `${l.stream}:${l.text}`)).toContain("stdout:out-b");
    expect(target.drainOutput()).toEqual([]);
    await target.stop();
  });

  it("keeps partial lines buffered until the newline arrives", async () => {
    const target = new ManagedTarget({
      command: process.execPath,
      args: [
        "-e",
        `process.stdout.write("par");\nsetTimeout(() => console.log("tial"), 150);`,
      ],
    });
    targets.push(target);
    let drained: Array<{ text: string }> = [];
    for (let i = 0; i < 40 && drained.length < 1; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      drained = drained.concat(target.drainOutput());
    }
    expect(drained.map((l) => l.text)).toEqual(["partial"]);
    await target.stop();
  });
});