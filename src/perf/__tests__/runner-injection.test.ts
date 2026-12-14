/**
 * Remote runner injection tests (artifact reads, cleanup, executable lookup)
 */

import { describe, it, expect } from "vitest";
import { readCollapsedFile } from "../tools/async-profiler.js";
import { readArtifactText, removeArtifact } from "../store/artifacts.js";
import { resolveExecutable } from "../runners/executable.js";
import { SshCommandRunner } from "../runners/ssh-runner.js";
import type {
  AsyncCommandHandle,
  CommandRunOptions,
  ExternalCommandRunner,
} from "../runners/runner.js";
import type { CommandResult } from "../types/index.js";

class FakeRunner implements ExternalCommandRunner {
  readonly readPaths: string[] = [];
  readonly removed: string[] = [];
  constructor(private readonly files: Record<string, string> = {}) {}
  async run(): Promise<CommandResult> {
    return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
  }
  async runAsync(): Promise<AsyncCommandHandle> {
    throw new Error("not implemented");
  }
  async readFile(path: string): Promise<Buffer> {
    this.readPaths.push(path);
    const value = this.files[path];
    if (value === undefined) {
      throw new Error(`missing ${path}`);
    }
    return Buffer.from(value, "utf8");
  }
  async removeFile(path: string): Promise<void> {
    this.removed.push(path);
  }
}

const noopOptions: CommandRunOptions = {};

describe("artifact reads honor the injected runner", () => {
  it("reads collapsed stacks through runner.readFile", async () => {
    const runner = new FakeRunner({ "/remote/app.collapsed": "a;b 10\nc 5\n\n" });
    const lines = await readCollapsedFile("/remote/app.collapsed", runner);
    expect(lines).toEqual(["a;b 10", "c 5"]);
    expect(runner.readPaths).toEqual(["/remote/app.collapsed"]);
  });

  it("reads artifact text through runner.readFile", async () => {
    const runner = new FakeRunner({ "/remote/report.txt": "hello" });
    expect(await readArtifactText(runner, "/remote/report.txt")).toBe("hello");
  });

  it("removes artifacts through runner.removeFile", async () => {
    const runner = new FakeRunner();
    await removeArtifact(runner, "/remote/tmp/perf.data");
    expect(runner.removed).toEqual(["/remote/tmp/perf.data"]);
  });

  it("keeps the runner options object untouched", () => {
    expect(noopOptions).toEqual({});
  });
});

describe("resolveExecutable chooses the right host", () => {
  it("resolves locally for a plain runner", () => {
    const resolved = resolveExecutable("sh", { runner: new FakeRunner() });
    expect(resolved).toBeDefined();
    expect(resolved?.startsWith("/")).toBe(true);
  });

  it("returns the bare name for an SSH runner", () => {
    const ssh = new SshCommandRunner({ host: "example.com" });
    expect(resolveExecutable("jcmd", { runner: ssh })).toBe("jcmd");
  });

  it("honors an explicit toolPaths override for SSH", () => {
    const ssh = new SshCommandRunner({ host: "example.com" });
    expect(
      resolveExecutable("jcmd", { runner: ssh, toolPaths: { jcmd: "/opt/jdk/bin/jcmd" } }),
    ).toBe("/opt/jdk/bin/jcmd");
  });
});
