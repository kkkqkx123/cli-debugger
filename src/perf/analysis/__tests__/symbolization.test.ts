/**
 * Unit tests for the native symbolization pipeline
 *
 * Tool invocations use an injected fake runner; executable discovery is
 * mocked so no real addr2line or /proc access is required.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExternalCommandRunner,
  AsyncCommandHandle,
  CommandRunOptions,
} from "../../runners/runner.js";
import type {
  CommandResult,
  CpuProfile,
  PerfTarget,
} from "../../types/index.js";
import { PerfError } from "../../errors.js";

vi.mock("../../capability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../capability.js")>();
  return {
    ...actual,
    findExecutable: vi.fn(() => undefined as string | undefined),
  };
});

import { findExecutable } from "../../capability.js";
import {
  countJitFrames,
  extractAddressesFromProfile,
  isUnknownSymbol,
  NativeProfiler,
  unknownRatioOfProfile,
} from "../native/index.js";
import { cpuProfile } from "../../compose/cpu-profile.js";

vi.mock("../cpu.js", async () => {
  const { parsePerfReport } =
    await import("../../parsers/native/perf-report.js");
  void parsePerfReport;
  return {
    CpuProfiler: class {
      config: unknown;
      constructor(options: { config?: unknown } = {}) {
        this.config = options.config;
      }
      async profile(): Promise<CpuProfile> {
        return {
          tool: "perf",
          durationMs: 1000,
          sampleCount: 100,
          foldedStacks: ["main;0x400123 60", "0x400456 40"],
          hotSpots: [
            { symbol: "main", percentage: 60 },
            { symbol: "0x400456", percentage: 40 },
          ],
        };
      }
    },
  };
});

const mockedFind = vi.mocked(findExecutable);

interface FakeRunner extends ExternalCommandRunner {
  calls: Array<{
    executable: string;
    args: string[];
    options?: CommandRunOptions;
  }>;
  impl: (
    executable: string,
    args: string[],
  ) => CommandResult | Promise<CommandResult>;
}

function createFakeRunner(
  impl: (
    executable: string,
    args: string[],
  ) => CommandResult | Promise<CommandResult>,
): FakeRunner {
  const calls: FakeRunner["calls"] = [];
  const runner: FakeRunner = {
    calls,
    impl,
    async run(
      executable: string,
      args: string[],
      options: CommandRunOptions = {},
    ): Promise<CommandResult> {
      calls.push({ executable, args, options });
      return impl(executable, args);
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

function addr2lineResult(pairs: Array<[string, string]>): CommandResult {
  const lines: string[] = [];
  for (const [func, file] of pairs) {
    lines.push(func, file);
  }
  return {
    exitCode: 0,
    stdout: `${lines.join("\n")}\n`,
    stderr: "",
    durationMs: 1,
  };
}

function profileWithAddresses(): CpuProfile {
  return {
    tool: "perf",
    durationMs: 1000,
    sampleCount: 100,
    foldedStacks: ["main;0x400123 60", "0x400456 40"],
    hotSpots: [
      { symbol: "main", percentage: 60 },
      { symbol: "0x400456", percentage: 40 },
    ],
  };
}

const localTarget: PerfTarget = { pid: 4242, runtime: "native", source: "pid" };

describe("symbolization helpers", () => {
  it("classifies unknown symbols", () => {
    expect(isUnknownSymbol("main")).toBe(false);
    expect(isUnknownSymbol("[unknown]")).toBe(true);
    expect(isUnknownSymbol("0x7f3a1b2c")).toBe(true);
    expect(isUnknownSymbol("libc.so.6")).toBe(false);
  });

  it("computes unknown ratios from hotspot weights", () => {
    const profile = profileWithAddresses();
    expect(unknownRatioOfProfile(profile)).toBeCloseTo(0.4, 5);
    expect(unknownRatioOfProfile({ ...profile, sampleCount: 0 })).toBe(0);
  });

  it("extracts unique addresses from stacks and hotspots", () => {
    const addresses = extractAddressesFromProfile(profileWithAddresses());
    expect(addresses).toContain("0x400123");
    expect(addresses).toContain("0x400456");
    expect(addresses).toHaveLength(2);
  });

  it("counts JIT frames", () => {
    expect(countJitFrames(["main;foo 10"])).toBe(0);
    expect(countJitFrames(["main;[JIT]compiled 10"])).toBe(1);
  });
});

describe("NativeProfiler.symbolize", () => {
  beforeEach(() => {
    mockedFind.mockReset();
  });

  it("rejects non-hex addresses without touching the runner", async () => {
    mockedFind.mockReturnValue("/usr/bin/addr2line");
    const runner = createFakeRunner(() => addr2lineResult([["f", "a:1"]]));
    const profiler = new NativeProfiler({ runner });
    await expect(
      profiler.symbolize(["not-an-address"], { binary: "/tmp/a" }),
    ).rejects.toBeInstanceOf(PerfError);
    expect(runner.calls).toHaveLength(0);
  });

  it("rejects shell metacharacters in binary paths", async () => {
    mockedFind.mockReturnValue("/usr/bin/addr2line");
    const runner = createFakeRunner(() => addr2lineResult([["f", "a:1"]]));
    const profiler = new NativeProfiler({ runner });
    await expect(
      profiler.symbolize(["0x400123"], { binary: "/tmp/a; rm -rf /" }),
    ).rejects.toBeInstanceOf(PerfError);
    expect(runner.calls).toHaveLength(0);
  });

  it("requires a binary and a tool", async () => {
    mockedFind.mockReturnValue(undefined);
    const profiler = new NativeProfiler({});
    await expect(profiler.symbolize(["0x400123"], {})).rejects.toBeInstanceOf(
      PerfError,
    );
  });
});

describe("NativeProfiler.symbolizeProfile", () => {
  let binaryFile: string;

  beforeEach(async () => {
    mockedFind.mockReset();
    delete process.env["DEBUGINFOD_URLS"];
    delete process.env["DEBUGGER_PERF_DEBUGINFOD_URL"];
    const dir = await mkdtemp(join(tmpdir(), "sym-"));
    binaryFile = join(dir, "app");
    await writeFile(binaryFile, "fake");
  });

  it("backfills folded stacks and preserves counts", async () => {
    mockedFind.mockImplementation((name: string) =>
      name === "addr2line" ? "/usr/bin/addr2line" : undefined,
    );
    const runner = createFakeRunner((_exe, args) => {
      const addresses = args.filter((arg) => arg.startsWith("0x"));
      expect(addresses.length).toBeGreaterThan(0);
      return addr2lineResult(
        addresses.map((address) =>
          address === "0x400123"
            ? ["helper", "helper.c:12"]
            : ["worker", "worker.c:34"],
        ),
      );
    });
    const profiler = new NativeProfiler({ config: {}, runner });
    const before = profileWithAddresses();
    const { profile: after, symbolization } = await profiler.symbolizeProfile(
      before,
      localTarget,
      {
        binary: binaryFile,
      },
    );
    expect(symbolization.enabled).toBe(true);
    expect(symbolization.totalAddresses).toBe(2);
    expect(symbolization.resolvedCount).toBe(2);
    expect(symbolization.unresolvedCount).toBe(0);
    expect(symbolization.sourcesUsed).toContain("local:addr2line");
    expect(symbolization.unknownBefore).toBeCloseTo(0.4, 5);
    expect(symbolization.unknownAfter).toBeLessThan(
      symbolization.unknownBefore,
    );
    expect(symbolization.improvement).toBeCloseTo(
      symbolization.unknownBefore - symbolization.unknownAfter,
      5,
    );
    expect(after.sampleCount).toBe(before.sampleCount);
    expect(after.hotSpots.map((entry) => entry.percentage)).toEqual(
      before.hotSpots.map((entry) => entry.percentage),
    );
    expect(after.foldedStacks.join("\n")).toContain("helper");
    expect(after.foldedStacks.join("\n")).toContain("worker");
    expect(after.foldedStacks.join("\n")).not.toContain("0x400123");
  });

  it("merges batch addresses into a single call", async () => {
    mockedFind.mockReturnValue("/usr/bin/addr2line");
    const runner = createFakeRunner((_exe, args) =>
      addr2lineResult(
        args
          .filter((arg) => arg.startsWith("0x"))
          .map(() => ["fn", "f.c:1"] as [string, string]),
      ),
    );
    const profiler = new NativeProfiler({ runner });
    await profiler.symbolizeProfile(
      {
        tool: "perf",
        durationMs: 100,
        sampleCount: 30,
        foldedStacks: ["0x400001 10", "0x400002 10", "0x400003 10"],
        hotSpots: [
          { symbol: "0x400001", percentage: 33 },
          { symbol: "0x400002", percentage: 33 },
          { symbol: "0x400003", percentage: 34 },
        ],
      },
      localTarget,
      { binary: binaryFile },
    );
    expect(runner.calls).toHaveLength(1);
    expect(
      runner.calls[0]?.args.filter((arg) => arg.startsWith("0x")),
    ).toHaveLength(3);
  });

  it("splits large batches by maxBatchSize", async () => {
    mockedFind.mockReturnValue("/usr/bin/addr2line");
    const runner = createFakeRunner((_exe, args) =>
      addr2lineResult(
        args
          .filter((arg) => arg.startsWith("0x"))
          .map(() => ["fn", "f.c:1"] as [string, string]),
      ),
    );
    const profiler = new NativeProfiler({ runner });
    await profiler.symbolizeProfile(
      {
        tool: "perf",
        durationMs: 100,
        sampleCount: 50,
        foldedStacks: [
          "0x400001 10",
          "0x400002 10",
          "0x400003 10",
          "0x400004 10",
          "0x400005 10",
        ],
        hotSpots: [
          { symbol: "0x400001", percentage: 20 },
          { symbol: "0x400002", percentage: 20 },
          { symbol: "0x400003", percentage: 20 },
          { symbol: "0x400004", percentage: 20 },
          { symbol: "0x400005", percentage: 20 },
        ],
      },
      localTarget,
      { binary: binaryFile, maxBatchSize: 2 },
    );
    expect(runner.calls.length).toBeGreaterThan(1);
  });

  it("annotates unresolved frames and suggests debuginfod", async () => {
    mockedFind.mockReturnValue("/usr/bin/addr2line");
    const runner = createFakeRunner((_exe, args) =>
      addr2lineResult(
        args
          .filter((arg) => arg.startsWith("0x"))
          .map(() => ["??", "??:0"] as [string, string]),
      ),
    );
    const profiler = new NativeProfiler({ runner });
    const { profile: after, symbolization } = await profiler.symbolizeProfile(
      profileWithAddresses(),
      localTarget,
      { binary: binaryFile },
    );
    expect(symbolization.resolvedCount).toBe(0);
    expect(symbolization.unresolvedCount).toBe(2);
    expect(after.foldedStacks.join("\n")).toContain("[unresolved]");
    expect(symbolization.suggestions.join("\n")).toContain("debuginfod");
    expect(symbolization.unknownAfter).toBeCloseTo(
      symbolization.unknownBefore,
      5,
    );
  });

  it("mixes resolved replacements and unresolved markers in one pass", async () => {
    mockedFind.mockReturnValue("/usr/bin/addr2line");
    const runner = createFakeRunner((_exe, args) =>
      addr2lineResult(
        args
          .filter((arg) => arg.startsWith("0x"))
          .map((address) =>
            address === "0x400123"
              ? (["helper", "helper.c:12"] as [string, string])
              : (["??", "??:0"] as [string, string]),
          ),
      ),
    );
    const profiler = new NativeProfiler({ runner });
    const before = profileWithAddresses();
    const { profile: after, symbolization } = await profiler.symbolizeProfile(
      before,
      localTarget,
      {
        binary: binaryFile,
      },
    );
    expect(symbolization.resolvedCount).toBe(1);
    expect(symbolization.unresolvedCount).toBe(1);
    expect(after.foldedStacks.join("\n")).toContain("helper");
    expect(after.foldedStacks.join("\n")).toContain("0x400456 [unresolved]");
    expect(after.sampleCount).toBe(before.sampleCount);
    expect(after.hotSpots.map((entry) => entry.percentage)).toEqual(
      before.hotSpots.map((entry) => entry.percentage),
    );
  });

  it("degrades when no symbolizer is available", async () => {
    mockedFind.mockReturnValue(undefined);
    const runner = createFakeRunner(() => addr2lineResult([["fn", "f.c:1"]]));
    const profiler = new NativeProfiler({ runner });
    const before = profileWithAddresses();
    const { profile: after, symbolization } = await profiler.symbolizeProfile(
      before,
      localTarget,
      {
        binary: binaryFile,
      },
    );
    expect(after).toEqual(before);
    expect(symbolization.resolvedCount).toBe(0);
    expect(symbolization.degradations.length).toBeGreaterThan(0);
    expect(symbolization.suggestions.join("\n")).toContain("addr2line");
    expect(runner.calls).toHaveLength(0);
  });

  it("degrades when no binary can be located", async () => {
    mockedFind.mockReturnValue("/usr/bin/addr2line");
    const runner = createFakeRunner(() => addr2lineResult([["fn", "f.c:1"]]));
    const profiler = new NativeProfiler({});
    const remote: PerfTarget = {
      pid: 0,
      runtime: "native",
      source: "endpoint",
      remote: true,
    };
    const before = profileWithAddresses();
    const { profile: after, symbolization } = await profiler.symbolizeProfile(
      before,
      remote,
      {},
    );
    expect(after).toEqual(before);
    expect(symbolization.unresolvedCount).toBe(2);
    expect(symbolization.suggestions.join("\n")).toContain("--binary");
    expect(runner.calls).toHaveLength(0);
  });

  it("degrades on runner failure without throwing", async () => {
    mockedFind.mockReturnValue("/usr/bin/addr2line");
    const runner = createFakeRunner(() => {
      throw new Error("boom");
    });
    const profiler = new NativeProfiler({ runner });
    const before = profileWithAddresses();
    const { profile: after, symbolization } = await profiler.symbolizeProfile(
      before,
      localTarget,
      {
        binary: binaryFile,
      },
    );
    expect(after.sampleCount).toBe(before.sampleCount);
    expect(after.foldedStacks.join("\n")).toContain("[unresolved]");
    expect(symbolization.resolvedCount).toBe(0);
    expect(symbolization.degradations.length).toBeGreaterThan(0);
    expect(symbolization.suggestions.length).toBeGreaterThan(0);
  });

  it("runs remote symbolization on the target side without pulling files", async () => {
    mockedFind.mockReturnValue("/usr/bin/addr2line");
    const runner = createFakeRunner((_exe, args) =>
      addr2lineResult(
        args
          .filter((arg) => arg.startsWith("0x"))
          .map(() => ["remoteFn", "r.c:7"] as [string, string]),
      ),
    );
    const profiler = new NativeProfiler({ runner });
    const remote: PerfTarget = {
      pid: 9999,
      runtime: "native",
      source: "endpoint",
      remote: true,
    };
    const { symbolization } = await profiler.symbolizeProfile(
      profileWithAddresses(),
      remote,
      {
        binary: "/target/app",
      },
    );
    expect(runner.calls.length).toBeGreaterThan(0);
    expect(runner.calls[0]?.args).toContain("/target/app");
    expect(symbolization.resolvedCount).toBe(2);
  });

  it("returns the profile unchanged when no addresses exist", async () => {
    mockedFind.mockReturnValue("/usr/bin/addr2line");
    const runner = createFakeRunner(() => addr2lineResult([["fn", "f.c:1"]]));
    const profiler = new NativeProfiler({ runner });
    const clean: CpuProfile = {
      tool: "perf",
      durationMs: 100,
      sampleCount: 10,
      foldedStacks: ["main;helper 10"],
      hotSpots: [{ symbol: "main", percentage: 100 }],
    };
    const { profile: after, symbolization } = await profiler.symbolizeProfile(
      clean,
      localTarget,
      {
        binary: binaryFile,
      },
    );
    expect(after).toEqual(clean);
    expect(symbolization.totalAddresses).toBe(0);
    expect(runner.calls).toHaveLength(0);
  });
});

describe("symbolization config and security", () => {
  it("accepts debuginfodUrl in PerfConfig and maps the env var", async () => {
    const { PerfConfigSchema } = await import("../../../types/config.js");
    expect(PerfConfigSchema.parse({}).debuginfodUrl).toBeUndefined();
    expect(
      PerfConfigSchema.parse({ debuginfodUrl: "https://example.invalid" })
        .debuginfodUrl,
    ).toBe("https://example.invalid");
    const previous = process.env["DEBUGGER_PERF_DEBUGINFOD_URL"];
    process.env["DEBUGGER_PERF_DEBUGINFOD_URL"] = "https://env.invalid";
    try {
      const { ConfigLoader } = await import("../../../sdk/config/loader.js");
      const loaded = await new ConfigLoader().load();
      const perf = loaded.plugins["perf"] as { debuginfodUrl?: string };
      expect(perf.debuginfodUrl).toBe("https://env.invalid");
    } finally {
      if (previous === undefined) {
        delete process.env["DEBUGGER_PERF_DEBUGINFOD_URL"];
      } else {
        process.env["DEBUGGER_PERF_DEBUGINFOD_URL"] = previous;
      }
    }
  });

  it("marks symbolizer tools as low overhead", async () => {
    const { overheadFor, requiresDestructiveConsent } =
      await import("../../security.js");
    expect(overheadFor("addr2line")).toBe("low");
    expect(overheadFor("llvm-symbolizer")).toBe("low");
    expect(overheadFor("debuginfod-find")).toBe("low");
    expect(requiresDestructiveConsent("addr2line")).toBe(false);
  });

  it("prefers explicit debuginfodUrl over config and environment", async () => {
    delete process.env["DEBUGINFOD_URLS"];
    delete process.env["DEBUGGER_PERF_DEBUGINFOD_URL"];
    const profiler = new NativeProfiler({
      config: { debuginfodUrl: "https://config.invalid" },
    });
    expect(profiler.resolveDebuginfodUrl(undefined)).toBe(
      "https://config.invalid",
    );
    expect(profiler.resolveDebuginfodUrl("https://explicit.invalid")).toBe(
      "https://explicit.invalid",
    );
    process.env["DEBUGINFOD_URLS"] = "https://debuginfod.archlinux.org";
  });
});

describe("cpuProfile symbolization wiring", () => {
  beforeEach(() => {
    mockedFind.mockReset();
    mockedFind.mockReturnValue("/usr/bin/addr2line");
  });

  it("adds symbolization only when enabled", async () => {
    const runner = createFakeRunner((_exe, args) =>
      addr2lineResult(
        args
          .filter((arg) => arg.startsWith("0x"))
          .map(() => ["fn", "f.c:1"] as [string, string]),
      ),
    );
    const target: PerfTarget = { pid: 4242, runtime: "native", source: "pid" };
    const plain = await cpuProfile(target, {}, { config: {} });
    expect(plain.symbolization).toBeUndefined();
    expect(plain.profile.foldedStacks.join("\n")).toContain("0x400456");

    const dir = await mkdtemp(join(tmpdir(), "cpu-sym-"));
    const binaryFile = join(dir, "app");
    await writeFile(binaryFile, "fake");
    const symbolized = await cpuProfile(
      target,
      { symbolize: true, symbolBinary: binaryFile },
      { config: {}, runner },
    );
    expect(symbolized.symbolization?.enabled).toBe(true);
    expect(symbolized.symbolization?.resolvedCount).toBeGreaterThan(0);
    expect(runner.calls.length).toBeGreaterThan(0);
  });

  it("degrades instead of throwing when symbolization fails", async () => {
    mockedFind.mockReturnValue(undefined);
    const runner = createFakeRunner(() => addr2lineResult([["fn", "f.c:1"]]));
    const target: PerfTarget = { pid: 4242, runtime: "native", source: "pid" };
    const dir = await mkdtemp(join(tmpdir(), "cpu-sym-fail-"));
    const binaryFile = join(dir, "app");
    await writeFile(binaryFile, "fake");
    const result = await cpuProfile(
      target,
      { symbolize: true, symbolBinary: binaryFile },
      { config: {}, runner },
    );
    expect(result.symbolization?.enabled).toBe(true);
    expect(result.symbolization?.resolvedCount).toBe(0);
    expect(result.profile.foldedStacks.join("\n")).toContain("0x400456");
  });
});
