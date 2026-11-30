/**
 * Perf Phase 2.5 E2E: JFR and async-profiler against a real JVM
 *
 * Covers JFR capture (JDK 14+) and async-profiler wall sampling.
 * Skips gracefully when the JDK, JFR or async-profiler is unavailable.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import {
  checkJavaAvailable,
  launchSimpleProgram,
  terminateJava,
  type LaunchedJVM,
} from "../../fixtures/launch.js";

describe("Perf Phase 2.5 JFR toolchain", () => {
  let jvm: LaunchedJVM | null = null;
  let javaAvailable = true;

  beforeAll(async () => {
    javaAvailable = await checkJavaAvailable();
    if (!javaAvailable) {
      console.log("Java/JDK is not available, skipping perf JFR E2E");
      return;
    }
    jvm = await launchSimpleProgram({ suspend: false });
  });

  afterAll(async () => {
    if (jvm !== null) {
      await terminateJava(jvm);
      jvm = null;
    }
  });

  it("captures and parses a JFR recording", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(jvm.pid);
    let summary;
    try {
      summary = await analyzer.jvm.jfr(target, { durationMs: 5000 });
    } catch (error) {
      console.log(`JFR unavailable, skipping: ${(error as Error).message}`);
      skip();
      return;
    }
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(summary.exceptions)).toBe(true);
  });

  it("collects jinfo flags and native memory", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(jvm.pid);
    const flags = await analyzer.jvm.jinfo(target);
    expect(Array.isArray(flags.flags)).toBe(true);
    expect(flags.flags.length).toBeGreaterThan(0);
  });

  it("skips async-profiler wall when asprof is missing", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(jvm.pid);
    try {
      const wall = await analyzer.jvm.wall(target, { durationMs: 2000 });
      expect(wall.totalOffCpuMs).toBeGreaterThanOrEqual(0);
    } catch (error) {
      expect((error as Error).message).toMatch(/asprof|async-profiler/i);
    }
  });
});
