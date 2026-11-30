/**
 * Perf Phase 1 E2E: JDK toolchain against a real JVM fixture
 *
 * Covers jps discovery, heap summary, histogram and thread dump on a live
 * SimpleProgram process. Skips gracefully when no JDK is available.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import {
  checkJavaAvailable,
  launchSimpleProgram,
  terminateJava,
  type LaunchedJVM,
} from "../../fixtures/launch.js";

describe("Perf Phase 1 JDK toolchain", () => {
  let jvm: LaunchedJVM | null = null;
  let javaAvailable = true;

  beforeAll(async () => {
    javaAvailable = await checkJavaAvailable();
    if (!javaAvailable) {
      console.log("Java/JDK is not available, skipping perf JDK E2E");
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

  afterEach(async () => {
    // Keep the JVM alive across tests; nothing to clean per test
  });

  it("discovers the fixture JVM via jps", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const processes = await analyzer.probe.listJvms();
    const found = processes.find((entry) => entry.pid === jvm.pid);
    expect(found).toBeDefined();
    expect(found?.mainClass).toContain("SimpleProgram");
  });

  it("resolves the fixture PID to a JVM target", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(jvm.pid);
    expect(target.pid).toBe(jvm.pid);
    expect(target.runtime).toBe("jvm");
  });

  it("collects heap summary and histogram", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(jvm.pid);
    const summary = await analyzer.heap.summary(target);
    expect(summary.vmVersion).toMatch(/OpenJDK|Java/i);
    expect(summary.heapUsage.used).toBeGreaterThan(0);
    expect(summary.heapUsage.committed).toBeGreaterThanOrEqual(
      summary.heapUsage.used,
    );
    expect(summary.heapConfig.max).toBeGreaterThan(0);

    const histogram = await analyzer.heap.histogram(target, { top: 10 });
    expect(histogram.rows.length).toBeGreaterThan(0);
    expect(histogram.rows.length).toBeLessThanOrEqual(10);
    expect(histogram.totalBytes).toBeGreaterThan(0);
  });

  it("dumps threads and samples GC", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(jvm.pid);

    const dump = await analyzer.threads.dump(target);
    expect(dump.threads.length).toBeGreaterThan(0);
    const main = dump.threads.find((thread) => thread.name === "main");
    expect(main).toBeDefined();

    const stats = await analyzer.threads.stateStats(target);
    expect(stats.length).toBeGreaterThan(0);

    const sample = await analyzer.gc.sampleOnce(target);
    expect(sample.ec).toBeGreaterThanOrEqual(0);
    expect(sample.oc).toBeGreaterThanOrEqual(0);
  });

  it("samples GC continuously", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(jvm.pid);
    let callbacks = 0;
    const stats = await analyzer.gc.sample(target, {
      intervalMs: 500,
      durationMs: 1500,
      onSample: () => {
        callbacks += 1;
      },
    });
    expect(stats.samples.length).toBeGreaterThanOrEqual(1);
    expect(callbacks).toBe(stats.samples.length);
  });
});
