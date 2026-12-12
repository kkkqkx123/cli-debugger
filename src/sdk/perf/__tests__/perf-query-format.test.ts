/**
 * Perf query, format and event emitter coverage
 *
 * Completes the deprecated standalone helpers, the filterHotspots patterns,
 * every createPerfFormat renderer and the emitter alert/point/error paths.
 */

import { describe, it, expect, vi } from "vitest";
import { topHotspots, filterStacks, summarizeMemory, findDeadlocks, createPerfQuery } from "../query.js";
import { createPerfFormat } from "../format.js";
import { PerfEventEmitter } from "../events.js";
import { createPerfClient } from "../index.js";
import type { CpuProfile, MemoryProfile, ThreadDump, PerfTarget } from "../../../perf/types/index.js";

const TARGET: PerfTarget = { pid: 4242, runtime: "jvm", source: "pid" };

const CPU_PROFILE: CpuProfile = {
  tool: "perf",
  durationMs: 1000,
  sampleCount: 10,
  foldedStacks: ["a;b 1", "a;c 2", "d;e 3"],
  hotSpots: [
    { symbol: "app.main", percentage: 10 },
    { symbol: "gc.pause", percentage: 90 },
    { symbol: "app.helper", percentage: 5 },
  ],
};

const MEMORY_PROFILE: MemoryProfile = {
  tool: "massif",
  peakBytes: 4096,
  topAllocs: [
    { location: "small", sizeBytes: 100, count: 1 },
    { location: "large", sizeBytes: 900, count: 2 },
    { location: "medium", sizeBytes: 500, count: 3 },
  ],
  timeline: [],
};

describe("perf query", () => {
  it("exposes deprecated standalone helpers", () => {
    expect(topHotspots(CPU_PROFILE)[0]?.symbol).toBe("gc.pause");
    expect(topHotspots(CPU_PROFILE, 1)).toHaveLength(1);
    expect(filterStacks(CPU_PROFILE, "a;c")).toEqual(["a;c 2"]);
    expect(filterStacks(CPU_PROFILE, /d;/)).toEqual(["d;e 3"]);
    expect(summarizeMemory(MEMORY_PROFILE)[0]?.location).toBe("large");
    expect(summarizeMemory(MEMORY_PROFILE, 1)).toHaveLength(1);
    const dump = { deadlocks: [["t1", "t2"]] } as unknown as ThreadDump;
    expect(findDeadlocks(dump)).toEqual([["t1", "t2"]]);
    expect(findDeadlocks({} as unknown as ThreadDump)).toEqual([]);
  });

  it("filters hotspots by top and pattern kinds", () => {
    const query = createPerfQuery();
    expect(query.filterHotspots(CPU_PROFILE)).toHaveLength(3);
    expect(query.filterHotspots(CPU_PROFILE, { top: 1 })).toHaveLength(1);
    expect(query.filterHotspots(CPU_PROFILE, { pattern: "app." })).toHaveLength(2);
    expect(query.filterHotspots(CPU_PROFILE, { pattern: /gc\./ })).toHaveLength(1);
    expect(query.filterHotspots(CPU_PROFILE, { pattern: /nomatch/ })).toHaveLength(0);
  });

  it("clamps a non-positive top limit", () => {
    expect(topHotspots(CPU_PROFILE, 0)).toEqual([]);
    expect(createPerfQuery().filterHotspots(CPU_PROFILE, { top: -1 })).toEqual([]);
  });

  it("summarizes memory through the query module", () => {
    const query = createPerfQuery();
    expect(query.summarizeMemory(MEMORY_PROFILE, 2)).toHaveLength(2);
    expect(query.summarizeMemory(MEMORY_PROFILE)[0]?.location).toBe("large");
  });
});

describe("perf format", () => {
  it("renders every result kind as Markdown strings", () => {
    const format = createPerfFormat();
    expect(typeof format.markdown("cpu.profile", CPU_PROFILE)).toBe("string");
    expect(format.cpu(CPU_PROFILE)).toContain("cpu.profile");
    expect(format.memory(MEMORY_PROFILE)).toContain("mem.profile");
    expect(typeof format.threads({ deadlocks: [] } as unknown as ThreadDump)).toBe("string");
    expect(typeof format.gate({ pass: true, violations: [] } as never)).toBe("string");
    expect(typeof format.doctor({ checks: [] } as never)).toBe("string");
  });

  it("renders JSON pretty and compact", () => {
    const format = createPerfFormat();
    expect(format.json({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(format.json({ a: 1 }, false)).toBe('{"a":1}');
  });

  it("renders the capability catalog as Markdown tables", () => {
    const perf = createPerfClient();
    const format = createPerfFormat();
    expect(format.capabilities(perf.capabilities())).toContain("cpu.profile");
  });
});

describe("PerfEventEmitter", () => {
  it("emits alert, point and error payloads", () => {
    const emitter = new PerfEventEmitter();
    const alerts: unknown[] = [];
    const points: unknown[] = [];
    const errors: unknown[] = [];
    emitter.once("alert", (event) => alerts.push(event));
    emitter.on("point", (event) => points.push(event));
    emitter.on("error", (event) => errors.push(event));

    emitter.emitAlert("cpu > 1", 42, 1000);
    emitter.emitAlert("cpu > 1", 43, 1001);
    emitter.emitPoint({ at: 5 } as never);
    emitter.emitError("boom");

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ type: "alert", expression: "cpu > 1", value: 42, at: 1000 });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ type: "error", message: "boom" });

    // Removing a listener stops further deliveries.
    const seen: number[] = [];
    const onPoint = (event: { point: { t: number } }): void => {
      seen.push(event.point.t);
    };
    emitter.on("point", onPoint as never);
    emitter.emitPoint({ t: 5 } as never);
    emitter.off("point", onPoint as never);
    emitter.emitPoint({ t: 6 } as never);
    expect(seen).toEqual([5]);
  });

  it("swallows error emission when no error listener is registered", () => {
    const emitter = new PerfEventEmitter();
    expect(() => emitter.emitError("nobody is listening")).not.toThrow();
  });

  it("supports once via the typed overload", () => {
    const emitter = new PerfEventEmitter();
    const handler = vi.fn();
    emitter.once("profile", handler);
    emitter.emitProfile("cpu.profile", TARGET);
    emitter.emitProfile("cpu.profile", TARGET);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
