/**
 * Protocol-level E2E for the dotnet debug adapter (hosted).
 *
 * Probes a toolchain and adapter first: requires the .NET SDK plus
 * netcoredbg on PATH or an explicit DEBUGGER_E2E_DOTNET_ADAPTER launch
 * command. Skips gracefully when a component is missing so CI hosts
 * without .NET stay green.
 *
 * Covers the full core debug loop: launch with stop-on-entry, breakpoint
 * hit, stack/locals inspection, expression evaluation and stepping.
 */

import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DotnetClient } from "../../../../src/protocol/dotnet/client.js";
import { adapterCommandFromEnv, hasCommand } from "../../fixtures/dap-hosting.js";
import type { DebugConfig } from "../../../../src/types/config.js";

const ADAPTER_COMMAND =
  adapterCommandFromEnv("DEBUGGER_E2E_DOTNET_ADAPTER") ??
  (hasCommand("netcoredbg")
    ? ["netcoredbg", "--interpreter=vscode", "--server={port}"]
    : null);
const DOTNET_SDK = hasCommand("dotnet");
const RUNNABLE = ADAPTER_COMMAND !== null && DOTNET_SDK;

// 1-based source line of `total = Add(total, i);` inside the loop body.
const LOOP_LINE = 10;

let workDir: string | null = null;
let programDll: string | null = null;

const PROGRAM_CS = [
  "using System;",
  "class Program",
  "{",
  "    static int Add(int left, int right) => left + right;",
  "    static void Main()",
  "    {",
  "        var total = 0;",
  "        for (var i = 1; i <= 10; i++)",
  "        {",
  "            total = Add(total, i);",
  "            Console.WriteLine(total);",
  "        }",
  "    }",
  "}",
].join("\n");

const CSPROJ = [
  '<Project Sdk="Microsoft.NET.Sdk">',
  '  <PropertyGroup>',
  '    <OutputType>Exe</OutputType>',
  '    <TargetFramework>net8.0</TargetFramework>',
  '    <Nullable>enable</Nullable>',
  '  </PropertyGroup>',
  '</Project>',
].join("\n");

beforeAll(() => {
  if (!RUNNABLE) {
    console.log("dotnet adapter e2e skipped: no .NET SDK or adapter available");
    return;
  }
  const build = spawnSync("dotnet", ["--info"], { encoding: "utf8", timeout: 30000 });
  if (build.status !== 0) {
    console.log("dotnet adapter e2e skipped: dotnet --info failed");
    return;
  }
  workDir = null;
});

afterAll(async () => {
  if (workDir !== null) {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function buildProgram(): Promise<string | null> {
  if (workDir === null) {
    workDir = await mkdtemp(join(tmpdir(), "dotnet-e2e-"));
  }
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(workDir, "Program.cs"), PROGRAM_CS, "utf8");
  await writeFile(join(workDir, "hello.csproj"), CSPROJ, "utf8");
  const build = spawnSync("dotnet", ["build", "-c", "Debug", "-v", "q"], {
    cwd: workDir,
    encoding: "utf8",
    timeout: 120000,
  });
  if (build.status !== 0) {
    return null;
  }
  return join(workDir, "bin", "Debug", "net8.0", "hello.dll");
}

describe.skipIf(!RUNNABLE)("Experimental protocol E2E (dotnet, hosted adapter)", () => {
  it("launches with stop-on-entry and drives the breakpoint loop", async () => {
    programDll = await buildProgram();
    if (programDll === null) {
      console.log("dotnet adapter e2e skipped: build failed");
      return;
    }
    const port = 4831;
    const client = new DotnetClient({
      protocol: "dotnet",
      host: "127.0.0.1",
      port,
      timeout: 30000,
      adapterHosting: { command: ADAPTER_COMMAND!, port, waitFor: 20000 },
      launchConfig: {
        type: "coreclr",
        request: "launch",
        program: programDll,
        // Pause at the entry point so the breakpoint is in place before
        // the loop body starts running.
        stopOnEntry: true,
      },
    } as unknown as DebugConfig);
    try {
      await client.connect();
      expect(client.isConnected()).toBe(true);

      const threads = await client.threads();
      expect(threads.length).toBeGreaterThan(0);
      const threadId = threads[0]!.id;

      // Install the breakpoint while the target is paused on entry.
      const sourcePath = join(workDir!, "Program.cs");
      const breakpointId = await client.setBreakpoint(`${sourcePath}:${LOOP_LINE}`);
      expect(breakpointId).toBeTruthy();

      // Resume from entry and wait for the breakpoint stop.
      const stopPromise = client.waitForStopEvent(30000);
      await client.resume(threadId);
      const stopEvent = await stopPromise;
      expect(stopEvent).not.toBeNull();

      // The debugger must be paused with a stack and locals available.
      const frames = await client.stack(threadId);
      expect(frames.length).toBeGreaterThan(0);
      const locals = await client.locals(threadId, 0);
      expect(locals.length).toBeGreaterThan(0);

      // Evaluate a loop variable at the breakpoint.
      const evalResult = await client.eval("total", threadId, 0);
      expect(typeof evalResult.value).toBe("string");
      expect((evalResult.value as string).length).toBeGreaterThan(0);

      // Step over one statement and stop again.
      const stepPromise = client.waitForStopEvent(30000);
      await client.stepOver(threadId);
      const stepEvent = await stepPromise;
      expect(stepEvent).not.toBeNull();
    } finally {
      await client.close().catch(() => undefined);
    }
  }, 90000);
});
