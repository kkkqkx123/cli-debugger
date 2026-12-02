/**
 * Unit tests for the SSH transport
 */

import { describe, expect, it } from "vitest";
import {
  buildSshCommand,
  parseSshEndpoint,
  probeSshHost,
  quoteShellArg,
  SshCommandRunner,
} from "../runners/ssh-runner.js";
import { PerfError } from "../errors.js";
import { runBcc } from "../tools/syscall.js";

describe("ssh transport", () => {
  it("quotes remote args for the remote shell", () => {
    expect(quoteShellArg("jmap")).toBe("jmap");
    expect(quoteShellArg("-histo:live")).toBe("-histo:live");
    expect(quoteShellArg("a b;c")).toBe("'a b;c'");
    expect(quoteShellArg("o'clock")).toBe("'o'\\''clock'");
  });

  it("parses ssh endpoints", () => {
    expect(parseSshEndpoint("ssh://ops@db1")).toEqual({ host: "db1", user: "ops" });
    expect(parseSshEndpoint("ssh://db1:2222")).toEqual({ host: "db1", port: 2222 });
    expect(() => parseSshEndpoint("db1")).toThrow(PerfError);
    expect(() => parseSshEndpoint("ssh://db1:notaport")).toThrow(PerfError);
  });

  it("builds ssh argv with the separator before the destination", () => {
    const argv = buildSshCommand({ host: "db1", user: "ops", port: 2222 }, "jmap", ["-histo", "1"]);
    expect(argv).toContain("ops@db1");
    expect(argv.indexOf("--")).toBeLessThan(argv.indexOf("ops@db1"));
    expect(argv[argv.length - 1]).toBe("jmap -histo 1");
    expect(() => buildSshCommand({ host: " " }, "jmap", [])).toThrow(PerfError);
    expect(() => buildSshCommand({ host: "db1" }, " ", [])).toThrow(PerfError);
  });

  it("rejects empty hosts at construction", () => {
    expect(() => new SshCommandRunner({ host: " " })).toThrow(PerfError);
  });

  it("reports unreachable ssh hosts without hanging", async () => {
    const probe = await probeSshHost({ host: "127.0.0.1", port: 1 }, 5000);
    expect(probe.reachable).toBe(false);
    expect(typeof probe.reason).toBe("string");
  });

  it("rejects invalid bcc tool names without spawning", async () => {
    await expect(runBcc("../evil", [])).rejects.toThrow(PerfError);
    await expect(runBcc("", [])).rejects.toThrow(PerfError);
  });
});
