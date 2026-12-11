import { describe, expect, it } from "vitest";
import type { PerfCapability } from "../../../../perf/catalog/index.js";
import {
  assertPerfEnum,
  assertPerfFormat,
  validateCapabilityFlags,
  validateTargetSelection,
} from "../options.js";

const cpuProfile: PerfCapability = {
  name: "cpu.profile",
  group: "cpu",
  description: "test capability",
  runtimes: "all",
  outputKind: "CpuProfileResult",
  options: [{ flag: "--duration", value: "<time>", description: "Sampling duration" }],
  example: "dap perf run cpu.profile --pid 1 --duration 5s",
  implemented: true,
};

const noOptions: PerfCapability = {
  ...cpuProfile,
  name: "system.snapshot",
  options: [],
};

describe("validateTargetSelection", () => {
  it("accepts a single primary target", () => {
    expect(() => validateTargetSelection({ pid: "1" })).not.toThrow();
  });

  it("accepts --session alongside a primary target", () => {
    expect(() => validateTargetSelection({ pid: "1", session: "s1" })).not.toThrow();
  });

  it("rejects multiple primary targets and names them", () => {
    expect(() => validateTargetSelection({ pid: "1", port: "8080" })).toThrow(
      "Conflicting perf targets: --pid, --port",
    );
  });

  it("rejects --jmx with --remote", () => {
    expect(() => validateTargetSelection({ jmx: "a", remote: "b" })).toThrow(
      "Conflicting perf targets: --jmx, --remote",
    );
  });
});

describe("validateCapabilityFlags", () => {
  it("accepts a declared capability flag", () => {
    expect(() => validateCapabilityFlags(cpuProfile, { duration: "5s" })).not.toThrow();
  });

  it("rejects an undeclared capability flag with a suggestion", () => {
    expect(() => validateCapabilityFlags(cpuProfile, { event: "cpu" })).toThrow(
      "--event is not supported by 'cpu.profile'",
    );
    try {
      validateCapabilityFlags(cpuProfile, { event: "cpu" });
    } catch (error) {
      expect((error as { suggestions: string[] }).suggestions.join(" ")).toContain(
        "dap perf agent cpu.profile",
      );
    }
  });

  it("ignores unset, false and empty-array values", () => {
    expect(() =>
      validateCapabilityFlags(cpuProfile, {
        event: undefined,
        live: false,
        command: [],
      }),
    ).not.toThrow();
  });

  it("rejects any capability flag when the capability declares none", () => {
    expect(() => validateCapabilityFlags(noOptions, { duration: "5s" })).toThrow(
      "--duration is not supported by 'system.snapshot'",
    );
  });
});

describe("assertPerfFormat", () => {
  it("accepts known formats case-insensitively", () => {
    expect(() => assertPerfFormat("JSON")).not.toThrow();
    expect(() => assertPerfFormat("markdown")).not.toThrow();
    expect(() => assertPerfFormat(undefined)).not.toThrow();
  });

  it("rejects unknown formats", () => {
    expect(() => assertPerfFormat("yaml")).toThrow("Unsupported --format 'yaml'");
  });
});

describe("assertPerfEnum", () => {
  it("accepts allowed values and unset values", () => {
    expect(() => assertPerfEnum("--event", "wall", ["cpu", "wall"])).not.toThrow();
    expect(() => assertPerfEnum("--event", undefined, ["cpu", "wall"])).not.toThrow();
  });

  it("rejects values outside the set", () => {
    expect(() => assertPerfEnum("--event", "bogus", ["cpu", "wall"])).toThrow(
      "Unsupported --event 'bogus'",
    );
  });
});