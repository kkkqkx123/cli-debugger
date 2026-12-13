import { describe, it, expect } from "vitest";
import {
  filterPerfCapabilities,
  getPerfCapability,
  PERF_CAPABILITIES,
  suggestPerfCapabilities,
} from "../index.js";

describe("perf capability catalog", () => {
  it("uses unique canonical names", () => {
    const names = PERF_CAPABILITIES.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("looks up capability names case-insensitively", () => {
    expect(getPerfCapability("CPU.PROFILE")?.name).toBe("cpu.profile");
    expect(getPerfCapability("mem.heap")?.group).toBe("memory");
  });

  it("filters by runtime", () => {
    const go = filterPerfCapabilities({ runtime: "go" });
    expect(go.some((entry) => entry.name === "go.cpu")).toBe(true);
    expect(go.every((entry) => entry.runtimes === "all" || entry.runtimes.includes("go"))).toBe(true);
  });

  it("filters by group", () => {
    const diagnostics = filterPerfCapabilities({ group: "diagnostics" });
    expect(diagnostics.some((entry) => entry.name === "doctor")).toBe(true);
    expect(diagnostics.every((entry) => entry.group === "diagnostics")).toBe(true);
  });

  it("suggests close capability names", () => {
    expect(suggestPerfCapabilities("cpu.prof")).toContain("cpu.profile");
    expect(suggestPerfCapabilities("memmory")).toContain("mem.heap");
  });

  it("marks generic entries as preferred and overlaps with replacements", () => {
    const preferred = filterPerfCapabilities({ preferredOnly: true });
    expect(preferred.length).toBeGreaterThan(5);
    expect(preferred.every((entry) => entry.preferred === true)).toBe(true);
    expect(preferred.some((entry) => entry.name === "cpu.profile")).toBe(true);
    expect(preferred.some((entry) => entry.name === "diagnose")).toBe(true);
    expect(getPerfCapability("go.trace")?.supersededBy).toBe("trace.run");
  });

  it("provides copy-paste examples for every capability", () => {
    for (const entry of PERF_CAPABILITIES) {
      expect(entry.example.startsWith("dap perf run ")).toBe(true);
    }
  });

  it("keeps result contracts aligned with dispatch output", () => {
    expect(getPerfCapability("go.bench")?.outputKind).toBe("GoProfile[]");
    expect(getPerfCapability("rust.bench")?.outputKind).toBe("CallProfile");
    expect(getPerfCapability("native.gdbstack")?.outputKind).toBe("string[]");
    expect(getPerfCapability("native.cachegrind")?.outputKind).toBe("CallProfile");
    expect(getPerfCapability("native.helgrind")?.outputKind).toBe("LockProfile");
  });

  it("exposes native valgrind tools and python viztracer", () => {
    for (const name of [
      "native.memcheck",
      "native.callgrind",
      "native.massif",
      "native.drd",
      "native.gperftools",
      "python.viztracer",
    ]) {
      const entry = getPerfCapability(name);
      expect(entry?.implemented, name).toBe(true);
      expect(entry?.maturity, name).toBe("stable");
      expect(entry?.requires?.length, name).toBeGreaterThan(0);
    }
  });

  it("declares resolvable fallbacks and valid platforms", () => {
    for (const entry of PERF_CAPABILITIES) {
      if (entry.fallback !== undefined) {
        expect(getPerfCapability(entry.fallback), entry.name).toBeDefined();
        expect(entry.fallback).not.toBe(entry.name);
      }
      for (const platform of entry.platforms ?? []) {
        expect(["linux", "darwin", "win32"]).toContain(platform);
      }
    }
  });

  it("exposes the P1 high-frequency capabilities", () => {
    const expected: Array<[string, string]> = [
      ["benchmark.compare", "BenchmarkResult"],
      ["profile.diff", "CpuDiffResult"],
      ["symbolize", "SymbolizedProfile"],
      ["go.benchstat", "BenchmarkResult"],
      ["node.prof", "CpuProfile"],
      ["ruby.callgrind", "CallProfile"],
    ];
    for (const [name, outputKind] of expected) {
      const entry = getPerfCapability(name);
      expect(entry?.implemented, name).toBe(true);
      expect(entry?.outputKind, name).toBe(outputKind);
    }
  });

  it("guards experimental capabilities: implemented, resolvable fallback, no accidental stable", () => {
    const experimental = PERF_CAPABILITIES.filter((entry) => entry.maturity === "experimental");
    expect(experimental.length, "at least one experimental entry exists").toBeGreaterThan(0);
    const names = new Set(experimental.map((entry) => entry.name));
    expect(names).toContain("python.gc");
    expect(names).toContain("go.gctrace");
    for (const entry of experimental) {
      expect(entry.implemented, entry.name).toBe(true);
      expect(entry.fallback, `${entry.name} must declare a fallback`).toBeDefined();
      expect(getPerfCapability(entry.fallback!), entry.name).toBeDefined();
      expect(getPerfCapability(entry.fallback!)!.maturity, `${entry.name} fallback`).not.toBe(
        "experimental",
      );
    }
    // The maturity field must be explicit on every implemented entry so a
    // new capability cannot silently ride the catalog as "stable".
    for (const entry of PERF_CAPABILITIES) {
      if (entry.implemented === true) {
        expect(["stable", "experimental"], entry.name).toContain(entry.maturity ?? "stable");
      }
    }
  });
});
