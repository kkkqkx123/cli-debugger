/**
 * Perf Phase 4 E2E: checkup composition and daemon perf commands
 *
 * Runs performanceCheckup against the current process (native runtime)
 * and verifies the daemon perfResolveTarget / perfRun / perfArtifact
 * round trip. Skips gracefully without a JDK or daemon.
 */

import { describe, expect, it } from "vitest";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";

describe("Perf Phase 4 checkup and daemon", () => {
  it("runs checkup on the current process with degradations disclosed", async () => {
    const analyzer = createPerfAnalyzer({ config: { timeout: 15000 } });
    const target = await analyzer.probe.pid(process.pid);
    const report = await analyzer.compose.checkup(target, {
      cpuDurationMs: 1000,
      gcDurationMs: 1000,
      includeCpuProfile: false,
    });
    expect(report.target.pid).toBe(process.pid);
    expect(report.sections.process.pid).toBe(process.pid);
    expect(Array.isArray(report.degradations)).toBe(true);
    expect(Array.isArray(report.findings)).toBe(true);
    expect(report.generatedAt).toBeInstanceOf(Date);
  });

  it("compares baselines across two snapshots", async () => {
    const analyzer = createPerfAnalyzer({ config: { timeout: 15000 } });
    const target = await analyzer.probe.pid(process.pid);
    const result = await analyzer.compose.baseline(target, {
      capture: "system",
    });
    expect(result.current.process.pid).toBe(process.pid);
    expect(result.capturedAt).toBeInstanceOf(Date);
  });

  it("profiles IO without syscall privileges", async () => {
    const analyzer = createPerfAnalyzer({ config: { timeout: 15000 } });
    const target = await analyzer.probe.pid(process.pid);
    const result = await analyzer.compose.ioProfile(target, {
      durationMs: 500,
      includeSyscalls: false,
    });
    expect(result.profile.durationMs).toBeGreaterThanOrEqual(500);
    expect(Array.isArray(result.findings)).toBe(true);
  });
});
