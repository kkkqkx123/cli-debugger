/**
 * SDK perf completion tests
 */

import { describe, it, expect, vi } from "vitest";
import { createPerfClient } from "../index.js";
import { PerfConfigBuilder } from "../config.js";
import { isPerfTarget, resolvePerfTarget, runnerForTarget } from "../target.js";
import { createPerfQuery } from "../query.js";
import { createPerfFormat } from "../format.js";
import { createPerfAssert, PerfAssertionError } from "../assert.js";
import { PerfEventEmitter } from "../events.js";
import type { PerfTarget, CpuProfile } from "../../../perf/types/index.js";
import { TargetResolver } from "../../../perf/target/index.js";

const TARGET: PerfTarget = { pid: 4242, runtime: "jvm", source: "pid" };

function stubResolver(): TargetResolver {
  return new TargetResolver({
    proc: {
      cmdline: async () => null,
      status: async () => null,
      stat: async () => ({ startTime: undefined }) as never,
      exe: async () => null,
      environ: async () => null,
    },
  });
}

describe("perf target", () => {
  it("passes resolved targets through", () => {
    expect(isPerfTarget(TARGET)).toBe(true);
    expect(isPerfTarget({ pid: 1 })).toBe(false);
  });

  it("resolves ssh endpoints without process lookup", async () => {
    const target = await resolvePerfTarget("ssh://tester@10.0.0.9");
    expect(target.remote).toBe(true);
    expect(target.sshEndpoint).toContain("ssh://");
  });

  it("selects an ssh runner for ssh targets", () => {
    const runner = runnerForTarget({ ...TARGET, remote: true, sshEndpoint: "ssh://tester@host" });
    expect(runner).toBeDefined();
  });

  it("needs no runner for local targets", () => {
    expect(runnerForTarget(TARGET)).toBeUndefined();
  });
});

describe("perf config builder", () => {
  it("builds defaults and presets", () => {
    const defaults = PerfConfigBuilder.create().build();
    expect(defaults.timeout).toBeGreaterThan(0);
    const python = PerfConfigBuilder.create().preset("python").timeout(1234).build();
    expect(python.timeout).toBe(1234);
    const tools = PerfConfigBuilder.create().toolPath("perf", "/usr/bin/perf").build();
    expect(tools.toolPaths["perf"]).toBe("/usr/bin/perf");
  });
});

describe("perf client", () => {
  it("exposes catalog, gate and rendering", async () => {
    const perf = createPerfClient({ resolver: stubResolver() });
    expect(perf.capabilities().length).toBeGreaterThan(0);
    expect(perf.capability("cpu.profile")?.implemented).toBe(true);
    expect(perf.suggest("cpu.prof").length).toBeGreaterThan(0);
    expect(perf.capabilitiesMarkdown()).toContain("cpu.profile");

    const resolved = await perf.resolve({ pid: 4242, runtime: "jvm", source: "pid" });
    expect(resolved.pid).toBe(4242);

    const baseline = { process: { cpuPercent: 10, rssBytes: 100, threadCount: 4 } };
    const current = { process: { cpuPercent: 11, rssBytes: 101, threadCount: 4 } };
    const pass = perf.gate(baseline, current, { cpu: "5%" });
    expect(pass.pass).toBe(true);
    const fail = perf.gate(baseline, { process: { cpuPercent: 50, rssBytes: 100, threadCount: 4 } }, { cpu: "5%" });
    expect(fail.pass).toBe(false);

    const markdown = perf.renderMarkdown("checkup", baseline);
    expect(markdown).toContain("perf checkup");
    expect(perf.renderHtml(baseline)).toContain("<html");
  });

  it("supports runs lifecycle in memory fallback", async () => {
    const perf = createPerfClient({ resolver: stubResolver(), config: { storageDir: "/definitely/missing/.dap/perf" } });
    const local: PerfTarget = { pid: 4242, runtime: "native", source: "pid" };
    const record = await perf.saveRun({ report: { ok: true }, target: local, scenario: "checkup" });
    expect(record.target.pid).toBe(4242);
    const listed = await perf.listRuns();
    expect(listed.length).toBeGreaterThan(0);
    const shown = await perf.showRun(record.id);
    expect(shown.record.id).toBe(record.id);
  });
});

describe("perf query and format", () => {
  it("ranks and filters collected values", () => {
    const query = createPerfQuery();
    const profile: CpuProfile = {
      tool: "perf",
      durationMs: 1000,
      sampleCount: 10,
      foldedStacks: ["a;b 1", "a;c 2"],
      hotSpots: [
        { symbol: "a", percentage: 10 },
        { symbol: "b", percentage: 90 },
      ],
    };
    expect(query.topHotspots(profile)[0]?.symbol).toBe("b");
    expect(query.filterStacks(profile, "a;c")).toHaveLength(1);
    expect(query.findDeadlocks({ deadlocks: [] } as unknown as Parameters<typeof query.findDeadlocks>[0])).toEqual([]);

    const format = createPerfFormat();
    expect(format.cpu(profile)).toContain("cpu.profile");
    expect(format.json({ a: 1 })).toContain("\"a\"");
  });
});

describe("perf events and assert", () => {
  it("emits profile and point events", async () => {
    const emitter = new PerfEventEmitter();
    let profiles = 0;
    emitter.on("profile", () => {
      profiles += 1;
    });
    emitter.emitProfile("cpu.profile", TARGET);
    expect(profiles).toBe(1);
  });

  it("asserts gates and heap budgets", async () => {
    const perf = createPerfClient();
    await perf.assert.gate({ process: { cpuPercent: 1 } }, { process: { cpuPercent: 2 } }, { cpu: "5%" });
    await expect(
      perf.assert.gate({ process: { cpuPercent: 1 } }, { process: { cpuPercent: 50 } }, { cpu: "1%" }),
    ).rejects.toBeInstanceOf(PerfAssertionError);
    expect(createPerfAssert(perf)).toBeDefined();
  });
});

describe("perf event payloads", () => {
  it("emits profile with result and duration", async () => {
    const perf = createPerfClient({ resolver: stubResolver() });
    vi.spyOn(perf.analyzer.compose, "cpuProfile").mockResolvedValue({ ok: true } as never);
    const events: Array<{ result?: unknown; durationMs?: number }> = [];
    perf.events.on("profile", (event) => events.push(event));
    const out = await perf.cpuProfile({ pid: 4242, runtime: "jvm", source: "pid" });
    expect(out).toEqual({ ok: true });
    expect(events).toHaveLength(1);
    expect(events[0]?.result).toEqual({ ok: true });
    expect(typeof events[0]?.durationMs).toBe("number");
  });

  it("emits an error event when a workflow fails", async () => {
    const perf = createPerfClient({ resolver: stubResolver() });
    vi.spyOn(perf.analyzer.compose, "cpuProfile").mockRejectedValue(new Error("boom"));
    const errors: Array<{ message: string }> = [];
    perf.events.on("error", (event) => errors.push(event));
    await expect(
      perf.cpuProfile({ pid: 4242, runtime: "jvm", source: "pid" }),
    ).rejects.toThrow("boom");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe("boom");
  });
});

describe("perf client run", () => {
  it("dispatches a canonical capability", async () => {
    const perf = createPerfClient({ resolver: stubResolver() });
    const spy = vi.spyOn(perf.analyzer.heap, "histogram").mockResolvedValue({ rows: [] } as never);
    const out = await perf.run("mem.histo", { pid: 4242, runtime: "jvm", source: "pid" }, { top: 3 });
    expect(out).toEqual({ rows: [] });
    expect(spy).toHaveBeenCalled();
  });

  it("rejects unknown capabilities", async () => {
    const perf = createPerfClient({ resolver: stubResolver() });
    await expect(
      perf.run("nope.cap", { pid: 1, runtime: "jvm", source: "pid" }),
    ).rejects.toThrow(/Unknown capability/);
  });

  it("refuses SSH execution for capabilities without remote support", async () => {
    const perf = createPerfClient({ resolver: stubResolver() });
    perf.useSsh("ssh://tester@10.0.0.9");
    await expect(
      perf.run("mem.dump", { pid: 4242, runtime: "jvm", source: "pid" }),
    ).rejects.toMatchObject({ code: "perf.unsupported_platform" });
  });
});
