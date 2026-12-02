/**
 * Perf P2 E2E: native symbolization pipeline (--symbolize / debuginfod)
 *
 * Uses a real addr2line against a locally compiled binary when the
 * toolchain exists; skips gracefully otherwise. No perf sampling is
 * required, so no privileges are needed. Remote execution is verified
 * with an injected runner to prove binaries stay on the target host.
 */

import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { findExecutable } from "../../../../src/perf/capability.js";
import { NativeProfiler } from "../../../../src/perf/analysis/native/index.js";
import type { CpuProfile, PerfTarget } from "../../../../src/perf/types/index.js";
import type { AsyncCommandHandle, CommandRunOptions, ExternalCommandRunner } from "../../../../src/perf/runner.js";
import type { CommandResult } from "../../../../src/perf/types/index.js";

function runnable(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

async function hasToolchain(): Promise<boolean> {
  if (findExecutable("addr2line") === undefined) {
    return false;
  }
  return runnable("gcc", ["--version"]);
}

function nmAddresses(nmOutput: string, symbol: string): string[] {
  const addresses: string[] = [];
  for (const line of nmOutput.split("\n")) {
    const match = /^([0-9a-fA-F]+)\s+\w\s+(\S+)/.exec(line.trim());
    if (match !== null && match[2] === symbol && match[1] !== undefined) {
      addresses.push(`0x${match[1].toLowerCase()}`);
    }
  }
  return addresses;
}

function runCapture(command: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", () => resolve({ code: 127, stdout: "" }));
    child.on("close", (code) => resolve({ code: code ?? 127, stdout }));
  });
}

describe("Perf P2 symbolization pipeline E2E", () => {
  it("symbolizes folded stacks with a debug binary", async () => {
    if (!(await hasToolchain())) {
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "perf-sym-e2e-"));
    const source = join(dir, "app.c");
    const binary = join(dir, "app");
    await writeFile(
      source,
      "int helper(void){return 42;}\nint main(void){return helper();}\n",
    );
    const compiled = await runCapture("gcc", ["-g", "-O0", "-no-pie", "-o", binary, source]);
    if (compiled.code !== 0) {
      return;
    }
    const nm = await runCapture("nm", [binary]);
    const helper = nmAddresses(nm.stdout, "helper")[0] ?? nmAddresses(nm.stdout, "main")[0];
    if (helper === undefined) {
      return;
    }
    const profile: CpuProfile = {
      tool: "perf",
      durationMs: 1000,
      sampleCount: 100,
      foldedStacks: [`main;${helper} 60`, "main 40"],
      hotSpots: [
        { symbol: "main", percentage: 40 },
        { symbol: helper, percentage: 60 },
      ],
    };
    const profiler = new NativeProfiler({});
    const target: PerfTarget = { pid: process.pid, runtime: "native", source: "pid" };
    const { profile: after, symbolization } = await profiler.symbolizeProfile(profile, target, {
      binary,
    });
    expect(symbolization.enabled).toBe(true);
    expect(symbolization.totalAddresses).toBe(1);
    expect(symbolization.resolvedCount).toBe(1);
    expect(symbolization.unknownAfter).toBeLessThanOrEqual(symbolization.unknownBefore);
    expect(after.sampleCount).toBe(profile.sampleCount);
    expect(after.foldedStacks.join("\n")).toContain("helper");
    expect(symbolization.sourcesUsed.some((entry) => entry.startsWith("local:"))).toBe(true);
  }, 60000);

  it("reports improvement amplitude for stripped binaries without throwing", async () => {
    if (findExecutable("addr2line") === undefined) {
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "perf-sym-strip-"));
    const source = join(dir, "app.c");
    const binary = join(dir, "app_stripped");
    await writeFile(source, "int main(void){return 0;}\n");
    const hasGcc = await runnable("gcc", ["--version"]);
    let address = "0x401000";
    let candidate = "/bin/true";
    if (hasGcc) {
      const compiled = await runCapture("gcc", ["-O2", "-no-pie", "-o", binary, source]);
      if (compiled.code === 0) {
        const stripped = await runCapture("strip", [binary]);
        if (stripped.code === 0) {
          const nm = await runCapture("nm", [binary]);
          address = nmAddresses(nm.stdout, "main")[0] ?? address;
          candidate = binary;
        } else {
          return;
        }
      } else {
        return;
      }
    }
    const profile: CpuProfile = {
      tool: "perf",
      durationMs: 1000,
      sampleCount: 50,
      foldedStacks: [`${address} 50`],
      hotSpots: [{ symbol: address, percentage: 100 }],
    };
    const profiler = new NativeProfiler({});
    const target: PerfTarget = { pid: process.pid, runtime: "native", source: "pid" };
    const { profile: after, symbolization } = await profiler.symbolizeProfile(profile, target, {
      binary: candidate,
    });
    expect(symbolization.enabled).toBe(true);
    expect(after.sampleCount).toBe(profile.sampleCount);
    // Either resolved (system binary has symbols) or degraded with guidance.
    if (symbolization.resolvedCount === 0) {
      expect(symbolization.suggestions.length).toBeGreaterThan(0);
      expect(after.foldedStacks.join("\n")).toContain("[unresolved]");
    } else {
      expect(symbolization.improvement).toBeGreaterThanOrEqual(0);
    }
  }, 60000);

  it("degrades to usable profile without symbols or sources", async () => {
    const profile: CpuProfile = {
      tool: "perf",
      durationMs: 500,
      sampleCount: 20,
      foldedStacks: ["0xdeadbeef 20"],
      hotSpots: [{ symbol: "0xdeadbeef", percentage: 100 }],
    };
    const profiler = new NativeProfiler({ config: { debuginfodUrl: undefined } });
    const remote: PerfTarget = { pid: 0, runtime: "native", source: "endpoint", remote: true };
    const { profile: after, symbolization } = await profiler.symbolizeProfile(profile, remote, {});
    expect(after.sampleCount).toBe(20);
    expect(symbolization.enabled).toBe(true);
    expect(symbolization.resolvedCount).toBe(0);
    expect(symbolization.suggestions.length).toBeGreaterThan(0);
    expect(symbolization.degradations.length).toBeGreaterThan(0);
  });

  it("executes remote symbolization on the target side", async () => {
    if (findExecutable("addr2line") === undefined) {
      return;
    }
    const calls: Array<{ executable: string; args: string[] }> = [];
    const runner: ExternalCommandRunner = {
      async run(executable: string, args: string[], _options: CommandRunOptions = {}): Promise<CommandResult> {
        void _options;
        calls.push({ executable, args });
        return { exitCode: 0, stdout: "remoteFn\nremote.c:9\n", stderr: "", durationMs: 1 };
      },
      async runAsync(executable: string, args: string[], options: CommandRunOptions = {}): Promise<AsyncCommandHandle> {
        const result = await runner.run(executable, args, options);
        return { cancel: async () => undefined, wait: async () => result };
      },
    };
    const profiler = new NativeProfiler({ runner });
    const remote: PerfTarget = { pid: 4242, runtime: "native", source: "endpoint", remote: true };
    const profile: CpuProfile = {
      tool: "perf",
      durationMs: 500,
      sampleCount: 10,
      foldedStacks: ["0x400123 10"],
      hotSpots: [{ symbol: "0x400123", percentage: 100 }],
    };
    const { profile: after, symbolization } = await profiler.symbolizeProfile(profile, remote, {
      binary: "/target/app",
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]?.args).toContain("/target/app");
    expect(symbolization.resolvedCount).toBe(1);
    expect(after.foldedStacks.join("\n")).toContain("remoteFn");
  });
});
