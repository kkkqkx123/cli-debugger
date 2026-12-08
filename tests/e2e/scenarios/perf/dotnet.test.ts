/**
 * Perf E2E: .NET toolchain (dotnet-trace speedscope, dotnet-counters)
 *
 * Builds a small console fixture, launches it, and profiles the live PID
 * through EventPipe. Skips when the SDK or diagnostic tools are missing.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import {
  hasCommand,
  sleep,
  stopChild,
} from "../../fixtures/language-toolchain.js";

const CSPROJ = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net8.0</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
    <Nullable>enable</Nullable>
  </PropertyGroup>
</Project>
`;

const PROGRAM = `
var list = new List<byte[]>();
var random = new Random();
var end = DateTime.UtcNow.AddSeconds(150);
while (DateTime.UtcNow < end)
{
    list.Add(new byte[4096]);
    if (list.Count > 2000) list.Clear();
    if (random.Next(100) == 0) GC.Collect();
    Thread.Sleep(5);
}
`;

let app: ChildProcess | null = null;
let appPid: number | undefined;
let ready = false;

beforeAll(async () => {
  if (
    !hasCommand("dotnet") ||
    !hasCommand("dotnet-trace") ||
    !hasCommand("dotnet-counters") ||
    !hasCommand("dotnet-dump") ||
    !hasCommand("dotnet-gcdump")
  ) {
    console.log("dotnet CLI or diagnostic tools missing, skipping");
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dotnet-e2e-"));
  await fs.writeFile(path.join(dir, "PerfFixture.csproj"), CSPROJ, "utf8");
  await fs.writeFile(path.join(dir, "Program.cs"), PROGRAM, "utf8");
  const out = path.join(dir, "out");
  const build = spawnSync(
    "dotnet",
    ["build", "-c", "Release", "-o", out, "--nologo"],
    { cwd: dir, encoding: "utf8", timeout: 240000 },
  );
  if (build.status !== 0) {
    console.log(`dotnet build failed: ${build.stderr.slice(0, 500)}`);
    return;
  }
  app = spawn("dotnet", [path.join(out, "PerfFixture.dll")], {
    stdio: "ignore",
  });
  appPid = app.pid;
  if (appPid === undefined) {
    return;
  }
  await sleep(2500);
  ready = app.exitCode === null;
}, 300000);

afterAll(() => {
  stopChild(app);
  app = null;
});

describe("Perf .NET toolchain", () => {
  it("detects dotnet-trace", async ({ skip }) => {
    if (!ready || appPid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(appPid);
    const detected = await analyzer.dotnet.detect(target);
    expect(detected.trace).toBe(true);
  }, 60000);

  it("collects GC counters from the live process", async ({ skip }) => {
    if (!ready || appPid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 60000 } });
    const target = await analyzer.probe.pid(appPid);
    try {
      const gc = await analyzer.dotnet.gc(target, { durationMs: 4000 });
      expect(gc.runtime).toBe("dotnet");
      expect(typeof gc.totalGcCount).toBe("number");
      expect(gc.totalPauseMs).toBeGreaterThanOrEqual(0);
    } catch (error) {
      const message = (error as Error).message;
      if (/diagnostics|ServerNotAvailable|Unable to connect/i.test(message)) {
        console.log(`dotnet diagnostics unavailable, skipping: ${message}`);
        skip();
        return;
      }
      throw error;
    }
  }, 120000);

  it("collects a speedscope CPU trace", async ({ skip }) => {
    if (!ready || appPid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 60000 } });
    const target = await analyzer.probe.pid(appPid);
    try {
      const profile = await analyzer.dotnet.cpu(target, { durationMs: 2000 });
      expect(profile.tool).toBe("dotnet-trace");
      expect(profile.foldedStacks.length).toBeGreaterThan(0);
      expect(profile.sampleCount).toBeGreaterThan(0);
    } catch (error) {
      const message = (error as Error).message;
      if (/diagnostics|ServerNotAvailable|Unable to connect/i.test(message)) {
        console.log(`dotnet diagnostics unavailable, skipping: ${message}`);
        skip();
        return;
      }
      throw error;
    }
  }, 180000);

  it("collects an object histogram with dumpheap -stat", async ({ skip }) => {
    if (!ready || appPid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({
      config: { timeout: 120000, allowDestructive: true },
    });
    const target = await analyzer.probe.pid(appPid);
    try {
      const heap = await analyzer.dotnet.heap(target, { top: 5 });
      expect(heap.tool).toBe("sos-histo");
      expect(heap.peakBytes).toBeGreaterThan(1_000_000);
      expect(heap.topAllocs.length).toBeGreaterThan(0);
    } catch (error) {
      const message = (error as Error).message;
      if (/diagnostics|ServerNotAvailable|Unable to connect/i.test(message)) {
        console.log(`dotnet diagnostics unavailable, skipping: ${message}`);
        skip();
        return;
      }
      throw error;
    }
  }, 240000);

  it("collects managed thread stacks", async ({ skip }) => {
    if (!ready || appPid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({
      config: { timeout: 120000, allowDestructive: true },
    });
    const target = await analyzer.probe.pid(appPid);
    try {
      const threads = await analyzer.dotnet.threads(target);
      expect(threads.threads.length).toBeGreaterThan(0);
      expect(threads.threads.some((thread) => thread.frames.length > 0)).toBe(
        true,
      );
    } catch (error) {
      const message = (error as Error).message;
      if (/diagnostics|ServerNotAvailable|Unable to connect/i.test(message)) {
        console.log(`dotnet diagnostics unavailable, skipping: ${message}`);
        skip();
        return;
      }
      throw error;
    }
  }, 240000);

  it("writes a gcdump artifact at the returned path", async ({ skip }) => {
    if (!ready || appPid === undefined) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({
      config: { timeout: 120000, allowDestructive: true },
    });
    const target = await analyzer.probe.pid(appPid);
    try {
      const gcdump = await analyzer.dotnet.gcdump(target);
      try {
        const stat = await fs.stat(gcdump.file);
        expect(stat.size).toBeGreaterThan(0);
      } finally {
        await fs.rm(gcdump.file, { force: true });
      }
    } catch (error) {
      const message = (error as Error).message;
      if (/diagnostics|ServerNotAvailable|Unable to connect/i.test(message)) {
        console.log(`dotnet diagnostics unavailable, skipping: ${message}`);
        skip();
        return;
      }
      throw error;
    }
  }, 120000);
});
