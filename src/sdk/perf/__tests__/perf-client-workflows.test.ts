/**
 * PerfClient workflow facade tests
 *
 * The composition methods forward to analyzer.compose capabilities; a spy on
 * the analyzer verifies the wiring without running external profiling tools.
 * The push* helpers are module-mocked so no network traffic happens.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPerfClient } from "../index.js";
import { TargetResolver } from "../../../perf/target/index.js";
import type { PerfTarget } from "../../../perf/types/index.js";

vi.mock("../../../perf/observe/continuous.js", () => ({
  pushFoldedStacks: vi.fn(async () => ({ ok: true })),
  pushPyroscope: vi.fn(async () => ({ ok: true })),
  pushPprofFile: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../../perf/diagnostics/doctor.js", () => ({
  runDoctor: vi.fn(async () => ({ checks: [] })),
}));

vi.mock("../../../perf/diagnostics/diagnose.js", () => ({
  runDiagnose: vi.fn(async () => ({ findings: [] })),
}));

vi.mock("../../../perf/observe/watch.js", () => ({
  runWatch: vi.fn(async (_target: unknown, options: { onPoint?: (p: unknown) => void }) => {
    options.onPoint?.({ at: 1, cpu: 5 });
    return { alerts: [{ expression: "cpu > 1", value: 5, at: 1 }] };
  }),
}));

import { pushFoldedStacks, pushPyroscope, pushPprofFile } from "../../../perf/observe/continuous.js";
import { runDoctor } from "../../../perf/diagnostics/doctor.js";
import { runDiagnose } from "../../../perf/diagnostics/diagnose.js";
import { runWatch } from "../../../perf/observe/watch.js";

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

describe("PerfClient workflow facade", () => {
  let perf: ReturnType<typeof createPerfClient>;

  beforeEach(() => {
    vi.clearAllMocks();
    perf = createPerfClient({ resolver: stubResolver() });
  });

  it("forwards checkup to compose.checkup", async () => {
    vi.spyOn(perf.analyzer.compose, "checkup").mockResolvedValue({ ok: true } as never);
    const out = await perf.checkup(TARGET);
    expect(out).toEqual({ ok: true });
  });

  it("forwards memoryProfile, gcAnalysis and jfrAnalysis", async () => {
    vi.spyOn(perf.analyzer.compose, "memoryProfile").mockResolvedValue({ tool: "massif" } as never);
    vi.spyOn(perf.analyzer.compose, "gcAnalysis").mockResolvedValue({ ok: true } as never);
    vi.spyOn(perf.analyzer.compose, "jfrAnalysis").mockResolvedValue({ ok: true } as never);
    await expect(perf.memoryProfile(TARGET)).resolves.toEqual({ tool: "massif" });
    await expect(perf.gcAnalysis(TARGET)).resolves.toEqual({ ok: true });
    await expect(perf.jfrAnalysis(TARGET)).resolves.toEqual({ ok: true });
  });

  it("forwards traceAnalysis, lockAnalysis, ioProfile and hangAnalysis", async () => {
    vi.spyOn(perf.analyzer.compose, "traceAnalysis").mockResolvedValue({ ok: true } as never);
    vi.spyOn(perf.analyzer.compose, "lock").mockResolvedValue({ ok: true } as never);
    vi.spyOn(perf.analyzer.compose, "ioProfile").mockResolvedValue({ ok: true } as never);
    vi.spyOn(perf.analyzer.compose, "hang").mockResolvedValue({ ok: true } as never);
    await expect(perf.traceAnalysis(TARGET)).resolves.toEqual({ ok: true });
    await expect(perf.lockAnalysis(TARGET)).resolves.toEqual({ ok: true });
    await expect(perf.ioProfile(TARGET)).resolves.toEqual({ ok: true });
    await expect(perf.hangAnalysis(TARGET)).resolves.toEqual({ ok: true });
  });

  it("forwards baseline and heapDiff through resolve", async () => {
    vi.spyOn(perf.analyzer.compose, "baseline").mockResolvedValue({ ok: true } as never);
    vi.spyOn(perf.analyzer.compose, "heapDiff").mockResolvedValue({ ok: true } as never);
    await expect(perf.baseline(TARGET)).resolves.toEqual({ ok: true });
    await expect(perf.heapDiff(TARGET)).resolves.toEqual({ ok: true });
  });

  it("forwards cpuDiff without resolving a target", async () => {
    const resolveSpy = vi.spyOn(perf, "resolve");
    vi.spyOn(perf.analyzer.compose, "cpuDiff").mockResolvedValue({ ok: true } as never);
    await expect(perf.cpuDiff({} as never, {} as never)).resolves.toEqual({ ok: true });
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it("runs doctor and diagnose with the client config", async () => {
    await perf.runDoctor({ target: TARGET });
    expect(runDoctor).toHaveBeenCalledWith(
      expect.objectContaining({ target: TARGET, config: perf.config }),
    );
    await perf.diagnose(TARGET, { depth: "quick" } as never);
    expect(runDiagnose).toHaveBeenCalledWith(TARGET, expect.objectContaining({ config: perf.config }));
  });

  it("streams watch points and alerts through the event emitter", async () => {
    const points: unknown[] = [];
    const alerts: unknown[] = [];
    perf.events.on("point", (event) => points.push(event.point));
    perf.events.on("alert", (event) => alerts.push(event));
    const result = await perf.watch(TARGET, {});
    expect(runWatch).toHaveBeenCalled();
    expect(result.alerts).toHaveLength(1);
    expect(points).toHaveLength(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ expression: "cpu > 1", value: 5 });
  });

  it("rejects continuous watch over an SSH runner", async () => {
    perf.useSsh("ssh://tester@10.0.0.9");
    await expect(perf.watch(TARGET)).rejects.toMatchObject({
      code: "perf.unsupported_platform",
    });
    expect(runWatch).not.toHaveBeenCalled();
  });

  it("pushes folded stacks and pprof files to external collectors", async () => {
    await perf.pushFoldedStacks("a;b 1", { url: "http://collector" } as never);
    await perf.pushPyroscope(["a;b 1"], { url: "http://collector" } as never);
    await perf.pushPprofFile("/tmp/profile.pprof", { url: "http://collector" } as never);
    expect(pushFoldedStacks).toHaveBeenCalledWith("a;b 1", expect.objectContaining({ url: "http://collector" }));
    expect(pushPyroscope).toHaveBeenCalled();
    expect(pushPprofFile).toHaveBeenCalledWith("/tmp/profile.pprof", expect.anything());
  });
});
