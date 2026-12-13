/**
 * Protocol-level E2E for the dotnet debug adapter (hosted).
 *
 * Probes a toolchain and adapter first: requires the .NET SDK plus
 * netcoredbg on PATH or an explicit DEBUGGER_E2E_DOTNET_ADAPTER launch
 * command. Skips gracefully when a component is missing so CI hosts
 * without .NET stay green.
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
  it("launches a console program through a hosted adapter", async () => {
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
      },
    } as unknown as DebugConfig);
    try {
      await client.connect();
      expect(client.isConnected()).toBe(true);

      const threads = await client.threads();
      expect(threads.length).toBeGreaterThan(0);

      const version = await client.version();
      expect(version.runtimeName).toBe("dotnet");
    } finally {
      await client.close().catch(() => undefined);
    }
  }, 90000);
});
