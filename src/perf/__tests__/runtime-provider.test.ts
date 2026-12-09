/**
 * Unit tests for the runtime provider registry and target resolution
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cpuProfile } from "../compose/cpu-profile.js";
import { TargetResolver } from "../target/index.js";
import type { ProcReader } from "../tools/proc.js";
import { checkPtraceAttach } from "../tools/ptrace.js";
import {
  clearRuntimeProviders,
  listRuntimeProviders,
  registerRuntimeProvider,
  resolveRuntimeProvider,
} from "../runtime/provider.js";
import { registerBuiltinRuntimeProviders } from "../runtime/index.js";
import type { CpuProfile, PerfTarget } from "../types/index.js";

function procFor(name: string, cmdline: string[]): ProcReader {
  return {
    async cmdline() {
      return cmdline;
    },
    async status() {
      return { name };
    },
    async stat() {
      return { startTime: 42 };
    },
    async exe() {
      return cmdline[0] ?? null;
    },
    async environ() {
      return {};
    },
  };
}

const fakeCpu: CpuProfile = {
  tool: "pprof-rs",
  durationMs: 100,
  sampleCount: 1,
  foldedStacks: ["main;work 1"],
  hotSpots: [{ symbol: "work", percentage: 90 }],
};

describe("runtime provider registry", () => {
  beforeEach(() => {
    clearRuntimeProviders();
  });

  afterEach(() => {
    clearRuntimeProviders();
    registerBuiltinRuntimeProviders();
  });

  it("registers built-in providers", () => {
    registerBuiltinRuntimeProviders();
    expect(resolveRuntimeProvider("rust")?.runtime).toBe("rust");
    expect(resolveRuntimeProvider("dotnet")?.runtime).toBe("dotnet");
    expect(resolveRuntimeProvider("ruby")?.runtime).toBe("ruby");
    expect(resolveRuntimeProvider("php")?.runtime).toBe("php");
    expect(listRuntimeProviders()).toHaveLength(9);
  });

  it("rejects duplicate registration", () => {
    registerRuntimeProvider({ runtime: "rust", async cpu() { return fakeCpu; } });
    expect(() =>
      registerRuntimeProvider({ runtime: "rust", async cpu() { return fakeCpu; } }),
    ).toThrow(/already registered/);
  });

  it("dispatches cpuProfile to the runtime provider first", async () => {
    registerRuntimeProvider({
      runtime: "rust",
      async cpu() {
        return fakeCpu;
      },
    });
    const target: PerfTarget = { pid: 10, runtime: "rust", source: "pid" };
    const result = await cpuProfile(target, { durationMs: 100 }, {});
    expect(result.profile.tool).toBe("pprof-rs");
    expect(result.hotSpots[0]?.symbol).toBe("work");
  });
});

describe("target resolution for language runtimes", () => {
  it("detects dotnet, ruby and php from process metadata", async () => {
    const dotnet = await new TargetResolver({
      proc: procFor("dotnet", ["/usr/bin/dotnet", "app.dll"]),
    }).resolve({ pid: 1 });
    expect(dotnet.runtime).toBe("dotnet");

    const ruby = await new TargetResolver({
      proc: procFor("ruby", ["ruby", "app.rb"]),
    }).resolve({ pid: 2 });
    expect(ruby.runtime).toBe("ruby");

    const php = await new TargetResolver({
      proc: procFor("php-fpm", ["php-fpm: pool www"]),
    }).resolve({ pid: 3 });
    expect(php.runtime).toBe("php");
  });

  it("honors an explicit runtime for compiled Rust binaries", async () => {
    const target = await new TargetResolver({
      proc: procFor("myapp", ["./myapp"]),
    }).resolve({ pid: 4, runtime: "rust" });
    expect(target.runtime).toBe("rust");
  });

  it("resolves dotnet-monitor endpoints", async () => {
    const target = await new TargetResolver().resolve({
      endpoint: "dotnet-monitor://10.0.0.5:52323",
    });
    expect(target.runtime).toBe("dotnet");
    expect(target.remote).toBe(true);
    expect(target.dotnetMonitorEndpoint).toBe("http://10.0.0.5:52323");
  });

  it("resolves remote http endpoints with an explicit dotnet runtime", async () => {
    const target = await new TargetResolver().resolve({
      endpoint: "http://10.0.0.7:52323",
      runtime: "dotnet",
    });
    expect(target.runtime).toBe("dotnet");
    expect(target.remote).toBe(true);
    expect(target.dotnetMonitorEndpoint).toBe("http://10.0.0.7:52323");
  });
});

describe("ptrace capability probe", () => {
  it("reports restricted ptrace_scope as unavailable", async () => {
    const capability = await checkPtraceAttach({
      tool: "rbspy",
      readScope: async () => 3,
    });
    expect(capability.available).toBe(false);
    expect(capability.suggestions.length).toBeGreaterThan(0);
  });

  it("treats scope 1 as restricted except for descendant targets", async () => {
    const capability = await checkPtraceAttach({
      tool: "rbspy",
      readScope: async () => 1,
    });
    expect(capability.available).toBe(false);
    expect(capability.scope).toBe(1);
    expect(capability.reason).toBe(
      "ptrace_scope is 1, rbspy attach works only for descendant targets",
    );
    expect(capability.suggestions.length).toBeGreaterThan(0);
  });

  it("allows attach when ptrace_scope disables Yama restrictions", async () => {
    const capability = await checkPtraceAttach({
      tool: "rbspy",
      readScope: async () => 0,
    });
    expect(capability.available).toBe(true);
    expect(capability.scope).toBe(0);
  });
});
