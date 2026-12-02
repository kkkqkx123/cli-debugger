/**
 * Tests for project-scoped socket and token path resolution
 */

import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import {
  pipeTokenFileName,
  resolveProjectSocketPath,
  resolveSocketPath,
  resolveTokenPath,
} from "../transport.js";

const originalProject = process.env["CLI_DEBUGGER_PROJECT"];

afterEach(() => {
  if (originalProject === undefined) {
    delete process.env["CLI_DEBUGGER_PROJECT"];
  } else {
    process.env["CLI_DEBUGGER_PROJECT"] = originalProject;
  }
});

describe("project-scoped sockets", () => {
  it("slugifies project names", () => {
    const socket = resolveProjectSocketPath("My Project!");
    if (os.platform() === "win32") {
      expect(socket).toBe("\\\\.\\pipe\\cli-debugger-my-project");
    } else {
      expect(path.basename(socket)).toBe("cli-debugger-my-project.sock");
    }
  });

  it("rejects empty project names", () => {
    expect(() => resolveProjectSocketPath("!!!")).toThrow();
  });

  it("uses CLI_DEBUGGER_PROJECT when no socket is given", () => {
    process.env["CLI_DEBUGGER_PROJECT"] = "demo";
    expect(resolveSocketPath()).toBe(resolveProjectSocketPath("demo"));
  });

  it("explicit socket overrides the project default", () => {
    process.env["CLI_DEBUGGER_PROJECT"] = "demo";
    const explicit = resolveSocketPath("/tmp/explicit.sock");
    expect(explicit).not.toBe(resolveProjectSocketPath("demo"));
    if (os.platform() !== "win32") {
      expect(explicit).toBe("/tmp/explicit.sock");
    }
  });
});

describe("token paths", () => {
  it.skipIf(os.platform() === "win32")("places the token next to the socket", () => {
    expect(resolveTokenPath("/tmp/cli.sock")).toBe("/tmp/cli.sock.token");
  });

  it("resolves bare socket names through the default directory", () => {
    const token = resolveTokenPath("my-daemon.sock");
    if (os.platform() !== "win32") {
      expect(token.startsWith(path.dirname(resolveSocketPath("my-daemon.sock")))).toBe(true);
    }
    expect(token.endsWith("my-daemon.sock.token")).toBe(true);
  });
});

describe("pipe token file names", () => {
  it("keeps the historical file name for the default daemon pipe", () => {
    expect(pipeTokenFileName("cli-debugger-daemon")).toBe("cli-debugger-daemon.token");
  });

  it("slugifies custom pipe names into distinct token files", () => {
    const alpha = pipeTokenFileName("cli-debugger-alpha");
    const beta = pipeTokenFileName("cli-debugger-beta");
    expect(alpha).toBe("cli-debugger-alpha.token");
    expect(beta).toBe("cli-debugger-beta.token");
    expect(alpha).not.toBe(beta);
  });

  it("falls back to the daemon name when the slug is empty", () => {
    expect(pipeTokenFileName("!!!")).toBe("cli-debugger-daemon.token");
  });
});