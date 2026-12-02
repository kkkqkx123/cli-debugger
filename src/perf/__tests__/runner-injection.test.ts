/**
 * Tests for runner injection into language tools so daemon / SSH
 * execution can replace the local command runner.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AsyncCommandHandle, CommandRunOptions, ExternalCommandRunner } from "../runners/runner.js";
import type { CommandResult } from "../types/index.js";

vi.mock("../capability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../capability.js")>();
  return { ...actual, findExecutable: vi.fn((name: string) => name) };
});

import { collectDotnetCounters } from "../tools/dotnet.js";
import { runPhpSpySnapshot } from "../tools/php.js";
import { runRbSpyDump, runStackProf } from "../tools/ruby.js";
import { runCargoFlamegraph } from "../tools/rust.js";
import { PhpProfiler } from "../profilers/php.js";
import { readArtifactText, removeArtifact } from "../artifacts.js";
import { DaemonCommandRunner } from "../runners/daemon-runner.js";

interface FakeRunner extends ExternalCommandRunner {
  calls: Array<{ executable: string; args: string[]; options?: CommandRunOptions }>;
}

function createFakeRunner(stdout: string): FakeRunner {
  const calls: FakeRunner["calls"] = [];
  const runner: FakeRunner = {
    calls,
    async run(
      executable: string,
      args: string[],
      options: CommandRunOptions = {},
    ): Promise<CommandResult> {
      calls.push({ executable, args, options });
      return { exitCode: 0, stdout, stderr: "", durationMs: 1 };
    },
    async runAsync(
      executable: string,
      args: string[],
      options: CommandRunOptions = {},
    ): Promise<AsyncCommandHandle> {
      const result = await runner.run(executable, args, options);
      return { cancel: async () => undefined, wait: async () => result };
    },
  };
  return runner;
}

describe("runner injection", () => {
  it("runs rbspy dump through the injected runner", async () => {
    const runner = createFakeRunner("Thread 0 (id: 1) (state: Running)\n    main.rb:1\n");
    const result = await runRbSpyDump(123, { runner });
    expect(result.stdout).toContain("Thread 0");
    expect(runner.calls[0]?.executable).toBe("rbspy");
    expect(runner.calls[0]?.args).toEqual(["snapshot", "--pid", "123"]);
  });

  it("runs stackprof through the injected runner", async () => {
    const runner = createFakeRunner("");
    await runStackProf(["ruby", "app.rb"], { runner, outputFile: "/tmp/out.json" });
    expect(runner.calls[0]?.executable).toBe("stackprof");
    expect(runner.calls[0]?.args.slice(0, 2)).toEqual(["run", "--mode=cpu"]);
  });

  it("runs phpspy snapshot through the injected runner", async () => {
    const runner = createFakeRunner("main;foo 3\nmain 1\n");
    const result = await runPhpSpySnapshot(55, { runner });
    expect(runner.calls[0]?.executable).toBe("phpspy");
    expect(runner.calls[0]?.args).toEqual(["-p", "55"]);
    expect(result.foldedStacks).toContain("main;foo 3");
  });

  it("collects dotnet counters through the injected runner", async () => {
    const runner = createFakeRunner(
      JSON.stringify({ ProviderName: "System.Runtime", Name: "gen-0-gc-count", Value: 2 }),
    );
    const result = await collectDotnetCounters(
      { pid: 7, runtime: "dotnet", source: "pid" },
      { runner, durationMs: 1000 },
    );
    expect(runner.calls[0]?.executable).toBe("dotnet-counters");
    expect(result.text).toContain("gen-0-gc-count");
  });

  it("runs cargo flamegraph through the injected runner", async () => {
    const runner = createFakeRunner("");
    const result = await runCargoFlamegraph(9, { runner, outputFile: "/tmp/f.svg" });
    expect(result.file).toBe("/tmp/f.svg");
    expect(runner.calls[0]?.executable).toBe("cargo");
    expect(runner.calls[0]?.args).toEqual([
      "flamegraph",
      "--pid",
      "9",
      "--output",
      "/tmp/f.svg",
    ]);
  });
});

describe("PHP extension detection", () => {
  it("detects Xdebug and SPX with the injected runner", async () => {
    const runner = createFakeRunner("[PHP Modules]\nxdebug\nspx\n");
    const detected = await new PhpProfiler({ runner }).detect();
    expect(runner.calls[0]?.executable).toBe("php");
    expect(runner.calls[0]?.args).toEqual(["-m"]);
    expect(detected.xdebug).toBe(true);
    expect(detected.spx).toBe(true);
  });
});

describe("artifact I/O through runners", () => {
  it("reads artifacts through the runner when available", async () => {
    const runner: ExternalCommandRunner = {
      async run() {
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      },
      async runAsync() {
        return {
          cancel: async () => undefined,
          wait: async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 }),
        };
      },
      async readFile() {
        return Buffer.from("remote-bytes");
      },
    };
    await expect(readArtifactText(runner, "/remote/x")).resolves.toBe("remote-bytes");
  });

  it("routes daemon runs by tool basename and pulls artifacts", async () => {
    const requests: Array<{ command: string; params?: Record<string, unknown> }> = [];
    const client = {
      request: (command: string, params?: Record<string, unknown>): Promise<unknown> => {
        requests.push({ command, params });
        if (command === "perfArtifact") {
          return Promise.resolve({
            path: "/tmp/x",
            bytes: 2,
            base64: Buffer.from("ok").toString("base64"),
          });
        }
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 });
      },
    };
    const runner = new DaemonCommandRunner(client);
    await runner.run("/usr/bin/rbspy", ["dump", "--pid", "1"]);
    expect(requests[0]?.params?.["tool"]).toBe("rbspy");
    await expect(runner.readFile("/tmp/x")).resolves.toEqual(Buffer.from("ok"));
    await removeArtifact(runner, "/tmp/x");
  });
});

describe("Ruby sampler selection", () => {  it("uses stackprof when rubySampler is stackprof and a command is provided", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stackprof-"));
    const file = join(dir, "profile.json");
    await writeFile(
      file,
      JSON.stringify({ mode: "cpu", samples: 10, frames: [{ name: "work", self: 10 }] }),
    );
    const runner = createFakeRunner("");
    const { RubyProfiler } = await import("../profilers/ruby.js");
    const profile = await new RubyProfiler({
      config: { rubySampler: "stackprof" },
      runner,
    }).cpu(
      { pid: 5, runtime: "ruby", source: "pid" },
      { command: ["ruby", "app.rb"], outputFile: file },
    );
    expect(runner.calls[0]?.executable).toBe("stackprof");
    expect(profile.tool).toBe("stackprof");
  });
});
