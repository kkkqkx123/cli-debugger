/**
 * Tests for JDK tool resolution and execution guards
 */

import { describe, expect, it } from "vitest";
import process from "node:process";
import { PerfError } from "../../errors.js";
import {
  ensureJvmTarget,
  parseJavaVersion,
  resolveJdkTool,
} from "../jdk.js";
import type { PerfTarget } from "../../types/index.js";

function jvmTarget(overrides: Partial<PerfTarget> = {}): PerfTarget {
  return {
    pid: 1234,
    runtime: "jvm",
    source: "pid",
    jdkHome: "/usr/lib/jvm/java-21-openjdk",
    ...overrides,
  };
}

describe("jdk tools", () => {
  it("rejects non-JVM targets", () => {
    expect(() =>
      ensureJvmTarget({ pid: 1, runtime: "go", source: "pid" }),
    ).toThrow(PerfError);
  });

  it("rejects remote targets without a local PID", () => {
    expect(() =>
      ensureJvmTarget({
        pid: 0,
        runtime: "jvm",
        source: "endpoint",
        remote: true,
      }),
    ).toThrow(PerfError);
  });

  it("accepts JVM targets", () => {
    expect(() => ensureJvmTarget(jvmTarget())).not.toThrow();
  });

  it("prefers explicit tool path overrides", () => {
    const override = process.execPath;
    const resolved = resolveJdkTool("jstat", jvmTarget(), {
      toolPaths: { jstat: override },
    });
    expect(resolved).toBe(override);
  });

  it("parses java -version output", () => {
    expect(parseJavaVersion('openjdk version "21.0.13.1" 2026-11-17\n')).toBe(
      "21.0.13.1",
    );
    expect(parseJavaVersion("no version")).toBeUndefined();
  });
});
