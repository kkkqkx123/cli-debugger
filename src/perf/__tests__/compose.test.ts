/**
 * Unit tests for Phase 4 composition, rules, security, report and remote
 */

import { describe, expect, it } from "vitest";
import { cpuDiff } from "../compose/cpu-diff.js";
import { evaluateRules } from "../compose/rules.js";
import { DaemonCommandRunner } from "../runners/daemon-runner.js";
import { PerfError } from "../errors.js";
import { PerfReporter, redactValue } from "../output/report.js";
import {
  describeRemoteTarget,
  parseJmxUrl,
  remoteTargetFromEndpoint,
} from "../runners/remote.js";
import { overheadFor, requireDestructiveConsent } from "../security.js";
import type { CpuProfile } from "../types/index.js";

function profile(symbols: Array<[string, number]>): CpuProfile {
  return {
    tool: "perf",
    durationMs: 1000,
    sampleCount: 1000,
    foldedStacks: symbols.map(([symbol, percent]) => `${symbol} ${Math.round(percent * 10)}`),
    hotSpots: symbols.map(([symbol, percentage]) => ({ symbol, percentage })),
  };
}

describe("compose and safety", () => {
  it("diffs cpu profiles with regression findings", () => {
    const baseline = profile([["hot", 10], ["gone", 5]]);
    const current = profile([["hot", 30], ["fresh", 4]]);
    const diff = cpuDiff(baseline, current, { top: 10, minDeltaPercent: 1 });
    expect(diff.added.map((entry) => entry.symbol)).toContain("fresh");
    expect(diff.removed.map((entry) => entry.symbol)).toContain("gone");
    expect(diff.changed[0]?.symbol).toBe("hot");
    expect(diff.findings.some((finding) => finding.code === "CPU_REGRESSION")).toBe(true);
  });

  it("evaluates checkup rules with overrides", () => {
    const findings = evaluateRules(
      { heapUsedRatio: 0.95, deadlocks: 1, gcPausePercent: 25, unknownRatio: 0.5 },
      { HEAP_USED_HIGH: { threshold: 0.99 } },
    );
    expect(findings.some((finding) => finding.code === "HEAP_USED_HIGH")).toBe(false);
    expect(findings.some((finding) => finding.code === "THREAD_DEADLOCK")).toBe(true);
    expect(findings.some((finding) => finding.code === "GC_PAUSE_PERCENT_HIGH")).toBe(true);
  });

  it("enforces destructive consent double gates", () => {
    expect(() => requireDestructiveConsent({ tool: "jmap" })).toThrow(PerfError);
    expect(() =>
      requireDestructiveConsent({ tool: "jmap", allowDestructive: true, confirmed: false }),
    ).toThrow(PerfError);
    expect(() =>
      requireDestructiveConsent({ tool: "jmap", allowDestructive: true, confirmed: true }),
    ).not.toThrow();
    expect(overheadFor("jmap")).toBe("high");
    expect(overheadFor("jstat")).toBe("low");
  });

  it("redacts secrets and home directories in reports", () => {
    const home = process.env["HOME"] ?? "/home/user";
    const redacted = redactValue({
      path: `${home}/app`,
      password: "hunter2",
      nested: ["jdbc:mysql://h/db?user=a&password=hunter2"],
    }) as Record<string, unknown>;
    expect(redacted["password"]).toBe("[redacted]");
    expect(String(redacted["path"])).not.toContain(home);
    expect(JSON.stringify(redacted["nested"])).not.toContain("hunter2");
    const reporter = new PerfReporter();
    const markdown = reporter.toMarkdown({ target: { pid: 1 }, findings: [], degradations: [] });
    expect(markdown).toContain("# Performance Report");
  });

  it("routes perf run through daemon IPC", async () => {
    const calls: Array<{ command: string; params?: Record<string, unknown> }> = [];
    const client = {
      request: (command: string, params?: Record<string, unknown>): Promise<unknown> => {
        calls.push({ command, params });
        return Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 1 });
      },
    };
    const runner = new DaemonCommandRunner(client);
    const result = await runner.run("jmap", ["-histo", "1"]);
    expect(result.exitCode).toBe(0);
    expect(calls[0]?.command).toBe("perfRun");
    const handle = await runner.runAsync("jmap", ["-histo", "1"]);
    await expect(handle.wait()).resolves.toMatchObject({ exitCode: 0 });
    await expect(handle.cancel()).resolves.toBeUndefined();
  });

  it("classifies remote targets by endpoint", () => {
    const jmx = remoteTargetFromEndpoint("service:jmx:rmi:///jndi/rmi://host:9999/jmxrmi", "jvm");
    expect(jmx.remote).toBe(true);
    expect(jmx.jmxEndpoint).toContain("jmxrmi");
    expect(describeRemoteTarget(jmx).channel).toBe("jfr-streaming");
    const pprof = remoteTargetFromEndpoint("http://host:6060/debug/pprof/", "go");
    expect(describeRemoteTarget(pprof).channel).toBe("pprof");
    const parsed = parseJmxUrl("service:jmx:rmi:///jndi/rmi://host:9999/jmxrmi");
    expect(parsed.port).toBe(9999);
  });
});
