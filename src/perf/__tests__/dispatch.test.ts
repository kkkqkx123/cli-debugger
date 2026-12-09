/**
 * Perf capability dispatcher tests
 */

import { describe, it, expect, vi } from "vitest";
import {
  dispatchPerfCapability,
  capabilityNeedsTarget,
  capabilitySupportsRemoteRunner,
  capabilitySupportsRemote,
  REMOTE_SUPPORT,
} from "../dispatch.js";
import type { PerfAnalyzer } from "../analysis/analyzer.js";
import type { PerfTarget } from "../types/index.js";
import { PerfError, PerfErrorCode } from "../errors.js";

const TARGET: PerfTarget = { pid: 4242, runtime: "jvm", source: "pid" };

describe("capability metadata", () => {
  it("marks target-free capabilities", () => {
    expect(capabilityNeedsTarget("doctor")).toBe(false);
    expect(capabilityNeedsTarget("python.instrument")).toBe(false);
    expect(capabilityNeedsTarget("cpu.profile")).toBe(true);
    expect(capabilityNeedsTarget("go.cpu")).toBe(true);
  });

  it("gates capabilities per remote runner kind", () => {
    expect(capabilitySupportsRemote("cpu.profile", "ssh")).toBe(true);
    expect(capabilitySupportsRemote("python.record", "ssh")).toBe(true);
    expect(capabilitySupportsRemote("go.cpu", "ssh")).toBe(true);
    expect(capabilitySupportsRemote("node.cpu", "ssh")).toBe(true);
    expect(capabilitySupportsRemote("mem.dump", "ssh")).toBe(false);
    expect(capabilitySupportsRemote("mem.dump", "daemon")).toBe(true);
    expect(capabilitySupportsRemote("unknown.capability", "ssh")).toBe(false);
    expect(Object.keys(REMOTE_SUPPORT).length).toBeGreaterThan(20);
  });

  it("marks capabilities that honor a remote runner", () => {
    expect(capabilitySupportsRemoteRunner("rust.cpu")).toBe(true);
    expect(capabilitySupportsRemoteRunner("dotnet.heap")).toBe(true);
    expect(capabilitySupportsRemoteRunner("php.cpu")).toBe(true);
    expect(capabilitySupportsRemoteRunner("native.symbols")).toBe(true);
    expect(capabilitySupportsRemoteRunner("cpu.profile")).toBe(true);
    expect(capabilitySupportsRemoteRunner("go.cpu")).toBe(false);
    expect(capabilitySupportsRemoteRunner("mem.profile")).toBe(true);
  });
});

describe("dispatchPerfCapability", () => {
  it("dispatches cpu.profile with the CLI default duration", async () => {
    const cpuProfile = vi.fn(async () => ({ ok: true }));
    const analyzer = { config: {}, compose: { cpuProfile } } as unknown as PerfAnalyzer;
    const out = await dispatchPerfCapability(analyzer, "cpu.profile", TARGET, {});
    expect(out).toEqual({ ok: true });
    expect(cpuProfile).toHaveBeenCalledWith(TARGET, expect.objectContaining({ durationMs: 8000 }));
  });

  it("honors an explicit duration override", async () => {
    const cpuProfile = vi.fn(async () => ({ ok: true }));
    const analyzer = { config: {}, compose: { cpuProfile } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "cpu.profile", TARGET, { durationMs: 1234 });
    expect(cpuProfile).toHaveBeenCalledWith(TARGET, expect.objectContaining({ durationMs: 1234 }));
  });

  it("dispatches mem.histo with a top override", async () => {
    const histogram = vi.fn(async () => ({ rows: [] }));
    const analyzer = { config: {}, heap: { histogram } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "mem.histo", TARGET, { top: 5 });
    expect(histogram).toHaveBeenCalledWith(TARGET, expect.objectContaining({ top: 5 }));
  });

  it("defaults checkup to json format and 5000ms cpu", async () => {
    const checkup = vi.fn(async () => ({ verdict: "ok" }));
    const analyzer = { config: {}, compose: { checkup } } as unknown as PerfAnalyzer;
    await dispatchPerfCapability(analyzer, "checkup", TARGET, {});
    expect(checkup).toHaveBeenCalledWith(
      TARGET,
      expect.objectContaining({ format: "json", cpuDurationMs: 5000 }),
    );
  });

  it("runs launch-style capabilities without a target", async () => {
    const pyinstrument = vi.fn(async () => ({ ok: true }));
    const analyzer = { config: {}, python: { pyinstrument } } as unknown as PerfAnalyzer;
    const out = await dispatchPerfCapability(analyzer, "python.instrument", undefined, {
      command: ["python", "app.py"],
    });
    expect(out).toEqual({ ok: true });
    expect(pyinstrument).toHaveBeenCalledWith(["python", "app.py"]);
  });

  it("requires a wrapped command for launch-style capabilities", async () => {
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    await expect(
      dispatchPerfCapability(analyzer, "python.instrument", undefined, {}),
    ).rejects.toBeInstanceOf(PerfError);
  });

  it("rejects a target-required capability without a target", async () => {
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    await expect(
      dispatchPerfCapability(analyzer, "cpu.profile", undefined),
    ).rejects.toMatchObject({ code: PerfErrorCode.InvalidTarget });
  });

  it("rejects an unknown capability as not implemented", async () => {
    const analyzer = { config: {} } as unknown as PerfAnalyzer;
    await expect(
      dispatchPerfCapability(analyzer, "does.not.exist", undefined),
    ).rejects.toMatchObject({ code: PerfErrorCode.NotImplemented });
  });
});
