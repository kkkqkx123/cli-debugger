/**
 * Integration tests for runtime provider wiring:
 * checkup degradations, Rust off-CPU dispatch and CPU fallback.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CpuProfile, OffCpuProfile, PerfTarget } from "../types/index.js";
import {
  clearRuntimeProviders,
  registerRuntimeProvider,
} from "../runtime/provider.js";
import { registerBuiltinRuntimeProviders, rustRuntimeProvider } from "../runtime/index.js";
import { performanceCheckup } from "../compose/checkup/index.js";
import { RustProfiler } from "../profilers/rust.js";
import { findExecutable } from "../capability.js";

vi.mock("../analysis/system.js", () => ({
  SystemProbe: class {
    async snapshot() {
      return {
        pid: 1,
        runtime: "rust" as const,
        cpuPercent: 0,
        rssBytes: 0,
        threadCount: 0,
      };
    }
    async system() {
      return {};
    }
  },
}));

vi.mock("../analysis/native/index.js", () => ({
  NativeProfiler: class {
    async offCpu(): Promise<OffCpuProfile> {
      return {
        tool: "perf",
        durationMs: 100,
        totalOffCpuMs: 100,
        hotSpots: [{ symbol: "wait", offCpuMs: 100, percentage: 100 }],
        foldedStacks: ["wait 100"],
      };
    }
  },
}));

vi.mock("../profilers/go.js", () => ({
  GoProfiler: class {
    async cpu(): Promise<never> {
      throw new Error("pprof endpoint is not reachable");
    }
  },
}));

vi.mock("../analysis/cpu.js", () => ({
  CpuProfiler: class {
    async profile(): Promise<CpuProfile> {
      return {
        tool: "perf",
        durationMs: 100,
        sampleCount: 1,
        foldedStacks: ["main;work 1"],
        hotSpots: [{ symbol: "work", percentage: 100 }],
      };
    }
  },
}));

vi.mock("../capability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../capability.js")>();
  return { ...actual, findExecutable: vi.fn(() => "/usr/bin/perf") };
});

const fakeCpu: CpuProfile = {
  tool: "pprof-rs",
  durationMs: 100,
  sampleCount: 1,
  foldedStacks: ["main;work 1"],
  hotSpots: [{ symbol: "work", percentage: 90 }],
};

const rustTarget: PerfTarget = { pid: 10, runtime: "rust", source: "pid" };

describe("provider checkup wiring", () => {
  beforeEach(() => {
    clearRuntimeProviders();
  });

  afterEach(() => {
    clearRuntimeProviders();
    registerBuiltinRuntimeProviders();
    vi.mocked(findExecutable).mockReturnValue("/usr/bin/perf");
  });

  it("records degradations for capabilities the provider lacks", async () => {
    registerRuntimeProvider({
      runtime: "rust",
      async cpu() {
        return fakeCpu;
      },
    });

    const report = await performanceCheckup(rustTarget, {}, { config: {} });
    const capabilities = report.degradations.map((entry) => entry.capability);
    expect(report.sections.cpu?.tool).toBe("pprof-rs");
    expect(capabilities).toContain("memory");
    expect(capabilities).toContain("gc");
    expect(capabilities).toContain("threads");
  });

  it("records a CPU degradation when the provider has no CPU method", async () => {
    registerRuntimeProvider({ runtime: "rust" });

    const report = await performanceCheckup(rustTarget, {}, { config: {} });
    expect(report.degradations.map((entry) => entry.capability)).toContain("cpu");
  });
});

describe("Rust provider off-CPU dispatch", () => {
  it("delegates off-CPU to NativeProfiler", async () => {
    const profile = await rustRuntimeProvider.offCpu?.(rustTarget, { durationMs: 100 }, {});
    expect(profile?.tool).toBe("perf");
    expect(profile?.totalOffCpuMs).toBe(100);
  });
});

describe("Rust CPU fallback", () => {
  beforeEach(() => {
    vi.mocked(findExecutable).mockReturnValue("/usr/bin/perf");
  });

  it("falls back to perf when pprof-rs is unavailable", async () => {
    const profile = await new RustProfiler({ config: {} }).cpu(rustTarget, {
      durationMs: 100,
    });
    expect(profile.tool).toBe("perf");
    expect(profile.foldedStacks).toContain("main;work 1");
  });

  it("rethrows the pprof error when perf is missing", async () => {
    vi.mocked(findExecutable).mockReturnValue(undefined);
    await expect(
      new RustProfiler({ config: {} }).cpu(rustTarget, { durationMs: 100 }),
    ).rejects.toThrow(/pprof endpoint is not reachable/);
  });
});
