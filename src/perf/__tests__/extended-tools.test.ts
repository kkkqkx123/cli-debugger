/**
 * Unit tests for Phase 2.5 / 3 tool guards and capability probes
 *
 * Tool execution itself needs real binaries; these tests cover endpoint
 * resolution, permission probes and guided errors without spawning.
 */

import { describe, expect, it } from "vitest";
import { checkPerfCapability } from "../capability.js";
import { parseJmxUrl } from "../runners/remote.js";
import { ensureExecutable } from "../tools/valgrind.js";
import { PerfError } from "../errors.js";

describe("extended tool guards", () => {
  it("probes perf capability without throwing", async () => {
    const check = await checkPerfCapability();
    expect(typeof check.available).toBe("boolean");
    expect(Array.isArray(check.suggestions)).toBe(true);
    if (!check.available) {
      expect(typeof check.reason).toBe("string");
    }
  });

  it("rejects unknown executables with guidance", () => {
    expect(() =>
      ensureExecutable("definitely-not-a-real-tool-xyz", { toolPaths: {} }),
    ).toThrow(PerfError);
  });

  it("rejects malformed jmx urls", () => {
    expect(() => parseJmxUrl("not a url")).toThrow(PerfError);
    expect(parseJmxUrl("service:jmx:rmi:///jndi/rmi://host/jmxrmi").port).toBe(9999);
  });
});
