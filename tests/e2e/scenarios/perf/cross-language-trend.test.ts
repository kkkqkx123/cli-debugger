/**
 * Perf P2 E2E: cross-language trend (unified metrics and multi-runtime views)
 *
 * Covers the full save, snapshot, trend and compare flow with real checkup
 * sampling on the current process plus synthetic multi-runtime runs. No JDK,
 * Go toolchain or py-spy is required; language differences are exercised
 * through constructed reports.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RunStore, readUnifiedMetrics } from "../../../../src/perf/store/index.js";
import {
  caliberNoteFor,
  computeUnifiedTrendStats,
  evaluateGate,
  extractUnifiedMetrics,
  parseThreshold,
} from "../../../../src/perf/gate/index.js";
import { formatTrendValue } from "../../../../src/perf/output/markdown/index.js";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import type { PerfTarget } from "../../../../src/perf/types/index.js";

function reportFor(runtime: string, rss: number, heap?: number, gcPause?: number): unknown {
  return {
    target: { pid: 1, runtime },
    sections: {
      process: { pid: 1, runtime, cpuPercent: 10, rssBytes: rss, threadCount: 4 },
      ...(heap === undefined ? {} : { memory: { totalBytes: heap } }),
      ...(gcPause === undefined ? {} : { gc: { totalPauseMs: gcPause, totalGcCount: 1 } }),
    },
    timeline: [{ t: 0, cpuPercent: 10, rssBytes: rss, threadCount: 4 }],
  };
}

describe("Perf P2 cross-language trend E2E", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "perf-e2e-trend-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("shows multi-run trend direction with missing counts", async () => {
    const store = new RunStore({ rootDir: root });
    const target: PerfTarget = { pid: 11, runtime: "jvm", source: "pid" };
    await store.save({ report: reportFor("jvm", 1000, 500, 10), target, scenario: "checkup" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.save({ report: reportFor("jvm", 1500, 800, 20), target, scenario: "checkup" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.save({ report: reportFor("jvm", 2000, undefined, undefined), target, scenario: "checkup" });

    const records = await store.list();
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(record.metrics).toBeDefined();
    }

    const ordered = [...records].reverse();
    const rssSeries = ordered.map((record) => record.metrics?.rss);
    expect(rssSeries.every((entry) => entry?.status === "ok")).toBe(true);
    const rssStats = computeUnifiedTrendStats(rssSeries.map((entry) => entry!));
    expect(rssStats.direction).toBe("up");
    expect(rssStats.changeRate).toBeCloseTo(100, 5);
    expect(rssStats.missing).toBe(0);

    const heapSeries = ordered.map((record) => record.metrics?.heap);
    const heapStats = computeUnifiedTrendStats(heapSeries.map((entry) => entry!));
    expect(heapStats.available).toBe(2);
    expect(heapStats.missing).toBe(1);
    expect(heapStats.first).toBe(500);
    expect(heapStats.last).toBe(800);
  }, 30000);

  it("groups multiple runtimes with caliber notes", async () => {
    const store = new RunStore({ rootDir: root });
    await store.save({
      report: reportFor("jvm", 1000, 600, 15),
      target: { pid: 21, runtime: "jvm", source: "pid" },
      scenario: "checkup",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.save({
      report: reportFor("native", 2000, undefined, undefined),
      target: { pid: 22, runtime: "native", source: "pid" },
      scenario: "checkup",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.save({
      report: reportFor("go", 3000, 900, 5),
      target: { pid: 23, runtime: "go", source: "pid" },
      scenario: "checkup",
    });

    const records = await store.list();
    const byRuntime = new Map<string, typeof records>();
    for (const record of records) {
      const list = byRuntime.get(record.target.runtime) ?? [];
      list.push(record);
      byRuntime.set(record.target.runtime, list);
    }
    expect(byRuntime.has("jvm")).toBe(true);
    expect(byRuntime.has("native")).toBe(true);
    expect(byRuntime.has("go")).toBe(true);

    const native = records.find((record) => record.target.runtime === "native");
    expect(native?.metrics?.heap.status).toBe("notApplicable");
    expect(native?.metrics?.gcPause.status).toBe("notApplicable");
    expect(formatTrendValue("heap", undefined, "notApplicable")).toBe("n/a");
    expect(caliberNoteFor("heap")).toContain("RSS");
  }, 30000);

  it("compares runs with unavailable markers and skips diffs", async () => {
    const store = new RunStore({ rootDir: root });
    const target: PerfTarget = { pid: 31, runtime: "jvm", source: "pid" };
    const base = await store.save({ report: reportFor("jvm", 1000, 500, 10), target, scenario: "a" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const curr = await store.save({ report: reportFor("jvm", 1200, undefined, 12), target, scenario: "b" });

    const baseSnap = (await readUnifiedMetrics(store, base.id)).snapshot;
    const currSnap = (await readUnifiedMetrics(store, curr.id)).snapshot;
    expect(baseSnap.heap.value).toBe(500);
    expect(currSnap.heap.status).toBe("missing");
    const delta = currSnap.rss.value! - baseSnap.rss.value!;
    expect(delta).toBe(200);
    const heapDelta = currSnap.heap.value === undefined || baseSnap.heap.value === undefined
      ? undefined
      : currSnap.heap.value - baseSnap.heap.value;
    expect(heapDelta).toBeUndefined();

    const file = path.join(root, "current.json");
    await fs.writeFile(file, JSON.stringify(reportFor("jvm", 1200, undefined, 12)), "utf8");
    const byFile = await readUnifiedMetrics(store, file);
    expect(byFile.snapshot.rss.value).toBe(1200);

    const latest = await readUnifiedMetrics(store, "latest");
    expect(latest.snapshot.rss.value).toBe(1200);
  }, 30000);

  it("reads old runs without snapshots through fallback parsing", async () => {
    const store = new RunStore({ rootDir: root });
    const target: PerfTarget = { pid: 41, runtime: "jvm", source: "pid" };
    const saved = await store.save({ report: reportFor("jvm", 1000, 500, 10), target, scenario: "old" });

    const metaPath = path.join(root, "runs", saved.id, "meta.json");
    const meta = JSON.parse(await fs.readFile(metaPath, "utf8")) as Record<string, unknown>;
    delete meta["metrics"];
    await fs.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    const indexPath = path.join(root, "index.json");
    const index = JSON.parse(await fs.readFile(indexPath, "utf8")) as Array<Record<string, unknown>>;
    for (const entry of index) {
      delete entry["metrics"];
    }
    await fs.writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");

    const fallback = await store.metricsFor(saved.id);
    expect(fallback.rss.value).toBe(1000);
    expect(fallback.heap.value).toBe(500);

    const baseline = reportFor("jvm", 1000, 500, 10);
    const current = reportFor("jvm", 1300, 700, 12);
    const gate = evaluateGate(baseline, current, [parseThreshold("rss", "100")], {
      baselineRunId: "a",
      currentRunId: "b",
    });
    expect(gate.pass).toBe(false);
    expect(gate.metrics[0]?.delta).toBe(300);

    const missingGate = evaluateGate(reportFor("jvm", 1000), reportFor("jvm", 2000), [parseThreshold("heap", "10MB")], {
      baselineRunId: "a",
      currentRunId: "b",
    });
    expect(missingGate.pass).toBe(true);
    expect(missingGate.metrics[0]?.delta).toBeUndefined();
  }, 30000);

  it("saves a real checkup and reads its snapshot without toolchain", async () => {
    const analyzer = createPerfAnalyzer({ config: { timeout: 15000 } });
    const target = await analyzer.probe.pid(process.pid);
    const checkup = await analyzer.compose.checkup(target, {
      cpuDurationMs: 200,
      gcDurationMs: 200,
      includeCpuProfile: false,
    });
    expect(checkup.sections.process.pid).toBe(process.pid);

    const store = new RunStore({ rootDir: root });
    const saved = await store.save({ report: checkup, target, scenario: "checkup" });
    expect(saved.metrics?.rss.status).toBe("ok");
    expect(saved.metrics?.cpu.status).toBe("ok");

    const unified = extractUnifiedMetrics(checkup, { fallback: true });
    expect(unified.rss.value).toBe(saved.metrics?.rss.value);
  }, 60000);
});
