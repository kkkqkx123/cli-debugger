import { describe, it, expect } from "vitest";
import {
  filterPerfCapabilities,
  getPerfCapability,
  PERF_CAPABILITIES,
  suggestPerfCapabilities,
} from "../../catalog.js";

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

  it("keeps legacy mappings and examples for migrated capabilities", () => {
    const withLegacy = PERF_CAPABILITIES.filter((entry) => entry.legacy !== undefined);
    expect(withLegacy.length).toBeGreaterThan(50);
    for (const entry of PERF_CAPABILITIES) {
      expect(entry.example.startsWith("dap perf run ")).toBe(true);
    }
  });
});
