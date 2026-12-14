/**
 * Unit tests for P2 cross-language trend (unified metrics and snapshots)
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  caliberNoteFor,
  computeTrendStats,
  computeUnifiedTrendStats,
  extractUnifiedMetrics,
  formatMetricValue,
  formatUnifiedValue,
  unitForMetric,
} from "../gate/index.js";
import { RunStore, readUnifiedMetrics } from "../store/index.js";
import { formatTrendValue, renderTrendMarkdown } from "../output/markdown/index.js";
import { gcTimelineFields } from "../diagnostics/diagnose.js";
import type { PerfTarget } from "../types/index.js";

const jvmTarget: PerfTarget = { pid: 100, runtime: "jvm", source: "pid" };
const nativeTarget: PerfTarget = { pid: 200, runtime: "native", source: "pid" };

function checkupReport(overrides: Record<string, unknown> = {}): unknown {
  return {
    target: { pid: 100, runtime: "jvm" },
    sections: {
      process: { pid: 100, runtime: "jvm", cpuPercent: 10, rssBytes: 1024, threadCount: 4 },
      memory: { totalBytes: 2048 },
      gc: { totalPauseMs: 50, totalGcCount: 3 },
      ...((overrides["sections"] as Record<string, unknown> | undefined) ?? {}),
    },
    ...overrides,
  };
}

describe("unified metric extraction priority", () => {
  it("prefers process snapshot over timeline tail", () => {
    const report = {
      target: { pid: 1, runtime: "jvm" },
      sections: { process: { cpuPercent: 10, rssBytes: 1000, threadCount: 2 } },
      timeline: [{ t: 0, cpuPercent: 99, rssBytes: 9999, threadCount: 99 }],
    };
    const unified = extractUnifiedMetrics(report);
    expect(unified.cpu.value).toBe(10);
    expect(unified.cpu.source).toBe("process");
    expect(unified.rss.value).toBe(1000);
    expect(unified.threads.value).toBe(2);
  });

  it("uses timeline tail as supplement when process is missing", () => {
    const report = {
      target: { pid: 1, runtime: "jvm" },
      timeline: [{ t: 0, cpuPercent: 33, rssBytes: 4096, threadCount: 7, gcPauseMs: 12 }],
    };
    const unified = extractUnifiedMetrics(report);
    expect(unified.cpu.value).toBe(33);
    expect(unified.cpu.source).toBe("timeline");
    expect(unified.rss.value).toBe(4096);
    expect(unified.gcPause.value).toBe(12);
  });

  it("reads managed heap from memory section without falling back to RSS", () => {
    const report = checkupReport();
    const unified = extractUnifiedMetrics(report);
    expect(unified.heap.value).toBe(2048);
    expect(unified.heap.source).toBe("heap");
    expect(unified.heap.value).not.toBe(unified.rss.value);
  });

  it("marks heap notApplicable for native runtimes", () => {
    const report = {
      target: { pid: 2, runtime: "native" },
      sections: { process: { cpuPercent: 5, rssBytes: 512, threadCount: 1 } },
    };
    const unified = extractUnifiedMetrics(report);
    expect(unified.heap.status).toBe("notApplicable");
    expect(unified.heap.value).toBeUndefined();
    expect(unified.gcPause.status).toBe("notApplicable");
    expect(unified.gcCount.status).toBe("notApplicable");
  });

  it("marks missing metrics for managed runtimes without zero fill", () => {
    const report = {
      target: { pid: 1, runtime: "jvm" },
      sections: { process: { cpuPercent: 5, rssBytes: 512, threadCount: 1 } },
    };
    const unified = extractUnifiedMetrics(report);
    expect(unified.heap.status).toBe("missing");
    expect(unified.heap.value).toBeUndefined();
    expect(unified.gcPause.status).toBe("missing");
  });

  it("distinguishes zero from missing", () => {
    const report = {
      target: { pid: 1, runtime: "jvm" },
      sections: {
        process: { cpuPercent: 0, rssBytes: 0, threadCount: 0 },
        gc: { totalPauseMs: 0, totalGcCount: 0 },
        memory: { totalBytes: 0 },
      },
    };
    const unified = extractUnifiedMetrics(report);
    expect(unified.cpu.status).toBe("ok");
    expect(unified.cpu.value).toBe(0);
    expect(unified.heap.status).toBe("ok");
    expect(unified.heap.value).toBe(0);
    expect(unified.gcPause.value).toBe(0);
    expect(formatMetricValue("rss", 0)).toBe("0 B");
    expect(formatUnifiedValue(unified.heap)).toBe("0 B");
  });

  it("resolves legacy deep fields only through fallback", () => {
    const legacy = { nested: { deep: { heapUsedBytes: 777 } }, target: { runtime: "jvm" } };
    const strict = extractUnifiedMetrics(legacy, { fallback: false });
    expect(strict.heap.status).toBe("missing");
    const withFallback = extractUnifiedMetrics(legacy, { fallback: true });
    expect(withFallback.heap.value).toBe(777);
    expect(withFallback.heap.source).toBe("fallback");
  });

  it("exposes units and caliber notes", () => {
    expect(unitForMetric("rss")).toBe("B");
    expect(unitForMetric("gcPause")).toBe("ms");
    expect(unitForMetric("threads")).toBe("count");
    expect(caliberNoteFor("heap")).toContain("RSS");
    expect(caliberNoteFor("gcPause")).toContain("managed");
  });
});

describe("trend statistics ignore missing points", () => {
  it("computes direction and rate from available points", () => {
    const stats = computeTrendStats([100, undefined, 150]);
    expect(stats.direction).toBe("up");
    expect(stats.changeRate).toBeCloseTo(50, 5);
    expect(stats.missing).toBe(1);
    expect(stats.available).toBe(2);
    expect(stats.first).toBe(100);
    expect(stats.last).toBe(150);
  });

  it("reports flat when fewer than two points are available", () => {
    const stats = computeTrendStats([undefined, 10]);
    expect(stats.direction).toBe("flat");
    expect(stats.missing).toBe(1);
  });

  it("counts notApplicable separately", () => {
    const stats = computeUnifiedTrendStats([
      { name: "heap", value: 10, unit: "B", source: "heap", status: "ok" },
      { name: "heap", value: undefined, unit: "B", source: "process", status: "notApplicable", note: "x" },
      { name: "heap", value: undefined, unit: "B", source: "heap", status: "missing" },
    ]);
    expect(stats.available).toBe(1);
    expect(stats.notApplicable).toBe(1);
    expect(stats.missing).toBe(1);
  });
});

describe("run store metric snapshots", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "perf-trend-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("solidifies a snapshot on save for disk and memory paths", async () => {
    const store = new RunStore({ rootDir: root });
    const report = checkupReport();
    const saved = await store.save({ report, target: jvmTarget, scenario: "checkup" });
    expect(saved.metrics?.rss.value).toBe(1024);
    expect(saved.metrics?.heap.value).toBe(2048);
    expect(saved.metrics?.gcPause.value).toBe(50);

    const fromMetrics = await store.metricsFor(saved.id);
    expect(fromMetrics.rss.value).toBe(1024);

    const index = await store.indexEntries();
    expect(index.find((entry) => entry.id === saved.id)?.metrics?.heap.value).toBe(2048);
  });

  it("keeps snapshots on the memory fallback path", async () => {
    const file = path.join(root, "not-a-directory");
    await fs.writeFile(file, "x", "utf8");
    const store = new RunStore({ rootDir: file });
    const saved = await store.save({ report: checkupReport(), target: jvmTarget, scenario: "checkup" });
    expect(saved.reportPath).toBe("");
    expect(saved.metrics?.cpu.value).toBe(10);
    const loaded = await store.metricsFor(saved.id);
    expect(loaded.cpu.value).toBe(10);
  });

  it("falls back to report parsing for runs without snapshots", async () => {
    const store = new RunStore({ rootDir: root });
    const saved = await store.save({ report: checkupReport(), target: jvmTarget, scenario: "one" });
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
    expect(fallback.rss.value).toBe(1024);
    expect(fallback.heap.value).toBe(2048);
  });

  it("resolves unified metrics for run refs and file refs", async () => {
    const store = new RunStore({ rootDir: root });
    const saved = await store.save({ report: checkupReport(), target: nativeTarget, scenario: "watch" });
    const byRef = await readUnifiedMetrics(store, saved.id);
    expect(byRef.snapshot.rss.value).toBe(1024);

    const file = path.join(root, "report.json");
    await fs.writeFile(file, JSON.stringify(checkupReport()), "utf8");
    const byFile = await readUnifiedMetrics(store, file);
    expect(byFile.snapshot.heap.value).toBe(2048);
  });
});

describe("diagnose timeline coverage", () => {
  it("extracts GC pause and count for timeline points", () => {
    expect(gcTimelineFields({} as never)).toEqual({});
    expect(
      gcTimelineFields({ gc: { totalPauseMs: 20, totalGcCount: 2 } } as never),
    ).toEqual({ gcPauseMs: 20, gcCount: 2 });
    expect(gcTimelineFields({ gc: { totalGcTimeMs: 30 } } as never)).toEqual({ gcPauseMs: 30 });
  });
});

describe("trend markdown stays missing-aware", () => {
  it("renders unavailable as n/a with unit conversion", () => {
    expect(formatTrendValue("rss", undefined)).toBe("n/a");
    expect(formatTrendValue("heap", 2048, "notApplicable")).toBe("n/a");
    expect(formatTrendValue("rss", 2048)).toContain("KiB");
    expect(formatTrendValue("cpu", 12.345)).toBe("12.35%");
  });

  it("renders trend tables without changing result rendering", () => {
    const output = renderTrendMarkdown(
      "rss",
      [
        { runId: "a", createdAt: "t1", runtime: "jvm", display: "1.0 KiB", raw: 1024, status: "ok" },
        { runId: "b", createdAt: "t2", runtime: "native", display: "n/a", raw: undefined, status: "missing" },
      ],
      { direction: "flat", changeRate: 0, missing: 1 },
    );
    expect(output).toContain("# perf trend rss");
    expect(output).toContain("n/a");
    expect(output).toContain("Missing points: 1");
  });
});
