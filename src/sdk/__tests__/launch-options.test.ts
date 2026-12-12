/**
 * SDK launch/attach option normalization tests
 *
 * Covers protocol auto-detection, every input validation branch and the
 * managed target passthrough (launchTarget is mocked).
 */

import { describe, it, expect, vi } from "vitest";
import {
  resolveLaunchProtocol,
  normalizeLaunchConfig,
  normalizeAttachConfig,
  launchManagedTarget,
} from "../launch.js";

const { launchTargetMock } = vi.hoisted(() => ({
  launchTargetMock: vi.fn(async () => ({
    stop: vi.fn(async () => undefined),
  })),
}));

vi.mock("../../daemon/launch.js", () => ({
  launchTarget: launchTargetMock,
}));

describe("resolveLaunchProtocol", () => {
  it("returns an explicit protocol name", () => {
    expect(resolveLaunchProtocol({ program: "whatever", protocol: "jdwp" })).toBe("jdwp");
  });

  it("auto-detects the protocol from the program name", () => {
    expect(resolveLaunchProtocol({ program: "server.py" })).toBe("py-debug");
  });

  it("throws when the protocol cannot be detected", () => {
    // Dotfiles have no meaningful extension and are not in the detection table.
    expect(() => resolveLaunchProtocol({ program: ".gitignore" })).toThrow(
      /Cannot detect a debug protocol/,
    );
  });
});

describe("normalizeLaunchConfig", () => {
  it("fills defaults for host, port and timeout", () => {
    const config = normalizeLaunchConfig({ program: "app.py" });
    expect(config.protocol).toBe("py-debug");
    expect(config.host).toBe("127.0.0.1");
    expect(config.timeout).toBeGreaterThan(0);
    expect(config["launch"]).toBe(true);
  });

  it("requires a non-empty program", () => {
    expect(() => normalizeLaunchConfig({ program: "" })).toThrow(/non-empty 'program'/);
  });

  it("rejects launching against a remote host without a launch command", () => {
    expect(() => normalizeLaunchConfig({ program: "app.py", host: "10.0.0.9" })).toThrow(
      /not supported; start the target on the remote host/,
    );
  });

  it("allows a remote host when a custom launch command is given", () => {
    const config = normalizeLaunchConfig({
      program: "app.py",
      host: "10.0.0.9",
      launchCommand: "python3 app.py",
    });
    expect(config.host).toBe("10.0.0.9");
  });

  it("maps deprecated args to launchArgs", () => {
    const config = normalizeLaunchConfig({ program: "app.py", args: ["--debug"] });
    expect(config["launchArgs"]).toEqual(["--debug"]);
  });

  it("defaults the LLDB target to the program", () => {
    const config = normalizeLaunchConfig({ program: "./bin/app", protocol: "lldb" });
    expect(config["target"]).toBe("./bin/app");
  });

  it("keeps an explicit LLDB target", () => {
    const config = normalizeLaunchConfig({ program: "run.sh", protocol: "lldb", target: "bin/app" });
    expect(config["target"]).toBe("bin/app");
  });

  it("honors timeoutMs over the deprecated timeout", () => {
    const config = normalizeLaunchConfig({ program: "app.py", timeout: 1000, timeoutMs: 2000 });
    expect(config.timeout).toBe(2000);
  });
});

describe("normalizeAttachConfig", () => {
  it("fills defaults and marks the config as attach", () => {
    const config = normalizeAttachConfig({ protocol: "jdwp", port: 5005 });
    expect(config.protocol).toBe("jdwp");
    expect(config.host).toBe("127.0.0.1");
    expect(config["launch"]).toBe(false);
  });

  it("requires a protocol", () => {
    expect(() => normalizeAttachConfig({} as never)).toThrow(/Attach requires a protocol/);
    expect(() => normalizeAttachConfig({ protocol: "" })).toThrow(/Attach requires a protocol/);
  });

  it("rejects invalid PID values", () => {
    expect(() => normalizeAttachConfig({ protocol: "lldb", pid: 0, target: "./app" })).toThrow(
      /positive integer/,
    );
    expect(() => normalizeAttachConfig({ protocol: "lldb", pid: 1.5, target: "./app" })).toThrow(
      /positive integer/,
    );
  });

  it("rejects PID attach for protocols other than lldb", () => {
    expect(() => normalizeAttachConfig({ protocol: "jdwp", pid: 1234 })).toThrow(
      /PID attach is only supported by lldb/,
    );
  });

  it("accepts a valid PID attach for lldb", () => {
    const config = normalizeAttachConfig({ protocol: "lldb", pid: 1234, target: "./app" });
    expect(config["attachPid"]).toBe(1234);
  });

  it("requires a target executable for lldb attach", () => {
    expect(() => normalizeAttachConfig({ protocol: "lldb" })).toThrow(/requires a 'target'/);
  });
});

describe("launchManagedTarget", () => {
  it("delegates to the daemon target launcher", async () => {
    const config = normalizeLaunchConfig({ program: "app.py" });
    const controller = await launchManagedTarget(config);
    expect(launchTargetMock).toHaveBeenCalledWith(config);
    expect(controller).not.toBeNull();
    await controller!.stop();
  });
});
