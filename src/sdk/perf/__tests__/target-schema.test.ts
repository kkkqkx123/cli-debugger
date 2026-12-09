/**
 * Perf target schema normalization tests
 */

import { describe, it, expect } from "vitest";
import { normalizePerfTargetInput } from "../target-schema.js";

describe("normalizePerfTargetInput", () => {
  it("recognizes a resolved target", () => {
    const parsed = normalizePerfTargetInput({ pid: 42, runtime: "jvm", source: "pid" });
    expect(parsed?.kind).toBe("resolved");
  });

  it("recognizes pid / port / endpoint / jmx / name inputs", () => {
    expect(normalizePerfTargetInput({ pid: 42 })?.kind).toBe("pid");
    expect(normalizePerfTargetInput({ port: 5005, host: "h" })?.kind).toBe("port");
    expect(normalizePerfTargetInput({ endpoint: "http://h:6060" })?.kind).toBe("endpoint");
    // A lone jmxEndpoint is treated as a protocol hint, matching the legacy parser.
    expect(
      normalizePerfTargetInput({ jmxEndpoint: "service:jmx:rmi:///jndi/rmi://h:9999/jmxrmi" })?.kind,
    ).toBe("hint");
    expect(normalizePerfTargetInput({ name: "java" })?.kind).toBe("name");
  });

  it("recognizes a protocol hint", () => {
    expect(normalizePerfTargetInput({ cdpPort: 9229 })?.kind).toBe("hint");
    expect(normalizePerfTargetInput({ pprofEndpoint: "http://h:6060" })?.kind).toBe("hint");
  });

  it("prefers pid over an accompanying hint (matches legacy ordering)", () => {
    expect(normalizePerfTargetInput({ pid: 42, launchPid: 7 })?.kind).toBe("pid");
  });

  it("prefers jmx over hint only when no hint field is present", () => {
    expect(
      normalizePerfTargetInput({ jmxEndpoint: "service:jmx:x", launchPid: 7 })?.kind,
    ).toBe("hint");
  });

  it("keeps extra fields instead of rejecting them (compat)", () => {
    const parsed = normalizePerfTargetInput({ pid: 42, extra: "ignored" });
    expect(parsed?.kind).toBe("pid");
  });

  it("returns undefined for non-objects and unknown shapes", () => {
    expect(normalizePerfTargetInput(42)).toBeUndefined();
    expect(normalizePerfTargetInput("java")).toBeUndefined();
    expect(normalizePerfTargetInput({})).toBeUndefined();
    expect(normalizePerfTargetInput({ pid: -1 })).toBeUndefined();
    expect(normalizePerfTargetInput({ pid: 1.5 })).toBeUndefined();
    expect(normalizePerfTargetInput({ name: "" })).toBeUndefined();
  });
});
