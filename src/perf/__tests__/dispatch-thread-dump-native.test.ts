/**
 * thread.dump native routing tests
 *
 * Native targets must use eu-stack (with a pstack fallback); JVM targets keep
 * using the jstack-backed ThreadDumper.
 */

import { describe, expect, it, vi } from "vitest";
import { dispatchPerfCapability } from "../dispatch.js";
import type { PerfAnalyzer } from "../analysis/analyzer.js";

const DUMP = { timestamp: new Date(), threads: [], deadlocks: [] };

describe("thread.dump native routing", () => {
  it("routes native targets to eu-stack", async () => {
    const euStack = vi.fn(async () => DUMP);
    const pstack = vi.fn(async () => DUMP);
    const dump = vi.fn(async () => DUMP);
    const analyzer = {
      config: {},
      native: { euStack, pstack },
      threads: { dump },
    } as unknown as PerfAnalyzer;
    const target = { pid: 7, runtime: "native", source: "pid" } as never;

    const result = await dispatchPerfCapability(analyzer, "thread.dump", target, {});

    expect(euStack).toHaveBeenCalledWith(target);
    expect(result).toBe(DUMP);
    expect(dump).not.toHaveBeenCalled();
  });

  it("falls back to pstack when eu-stack fails", async () => {
    const euStack = vi.fn(async () => {
      throw new Error("no eu-stack");
    });
    const pstack = vi.fn(async () => DUMP);
    const analyzer = {
      config: {},
      native: { euStack, pstack },
    } as unknown as PerfAnalyzer;
    const target = { pid: 8, runtime: "native", source: "pid" } as never;

    const result = await dispatchPerfCapability(analyzer, "thread.dump", target, {});

    expect(pstack).toHaveBeenCalledWith(target);
    expect(result).toBe(DUMP);
  });

  it("keeps jvm targets on the jstack dump", async () => {
    const dump = vi.fn(async () => DUMP);
    const analyzer = { config: {}, threads: { dump } } as unknown as PerfAnalyzer;
    const target = { pid: 9, runtime: "jvm", source: "pid" } as never;

    await dispatchPerfCapability(analyzer, "thread.dump", target, {});

    expect(dump).toHaveBeenCalledWith(target, { onlyDeadlocks: undefined });
  });
});
