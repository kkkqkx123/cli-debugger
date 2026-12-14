/**
 * Interactive watch timeline unit tests
 *
 * Covers output decisions, signal filtering/aggregation and sparkline
 * rendering with in-memory timelines only (no real processes).
 */

import { describe, it, expect } from "vitest";
import {
  checkWatchPointAlerts,
  decideWatchPresentation,
  filterWatchPoints,
  formatWatchStatusLine,
  renderWatchSparkline,
  shouldUseTui,
  summarizeWatchPoints,
  watchPointValue,
  watchTuiFallbackHint,
} from "../observe/watch.js";
import type { TimelinePoint } from "../diagnostics/diagnose.js";

function samplePoints(): TimelinePoint[] {
  return [
    { t: 0, cpuPercent: 10, rssBytes: 100, threadCount: 2 },
    { t: 1000, cpuPercent: 20, rssBytes: 200, threadCount: 4 },
    { t: 2000, cpuPercent: 30, threadCount: 6 },
  ];
}

describe("decideWatchPresentation", () => {
  it("enables TUI only on TTY without json-lines or CI", () => {
    expect(
      decideWatchPresentation({ tuiRequested: true, jsonLines: false, stdoutIsTTY: true, ci: false }),
    ).toBe("tui");
    expect(
      shouldUseTui({ tuiRequested: true, jsonLines: false, stdoutIsTTY: true, ci: false }),
    ).toBe(true);
  });

  it("falls back for pipes, redirects and CI", () => {
    expect(
      decideWatchPresentation({ tuiRequested: true, jsonLines: false, stdoutIsTTY: false, ci: false }),
    ).toBe("text");
    expect(
      decideWatchPresentation({ tuiRequested: true, jsonLines: false, stdoutIsTTY: true, ci: true }),
    ).toBe("text");
    expect(
      shouldUseTui({ tuiRequested: true, jsonLines: false, stdoutIsTTY: false, ci: false }),
    ).toBe(false);
  });

  it("forces json-lines fallback when requested", () => {
    expect(
      decideWatchPresentation({ tuiRequested: true, jsonLines: true, stdoutIsTTY: true, ci: false }),
    ).toBe("json-lines");
    expect(
      decideWatchPresentation({ tuiRequested: false, jsonLines: true, stdoutIsTTY: true, ci: false }),
    ).toBe("json-lines");
  });

  it("stays on text when TUI was not requested", () => {
    expect(
      decideWatchPresentation({ tuiRequested: false, jsonLines: false, stdoutIsTTY: true, ci: false }),
    ).toBe("text");
  });

  it("provides a single-line stderr hint without touching stdout", () => {
    expect(watchTuiFallbackHint("text")).toContain("falling back to text");
    expect(watchTuiFallbackHint("json-lines")).toContain("json-lines");
    expect(watchTuiFallbackHint("text")).not.toContain("\n");
  });
});

describe("filterWatchPoints", () => {
  it("keeps only requested signals plus t", () => {
    const filtered = filterWatchPoints(samplePoints(), ["cpu"]);
    expect(filtered).toHaveLength(3);
    expect(filtered[0]).toMatchObject({ t: 0, cpuPercent: 10 });
    expect(filtered[0]).not.toHaveProperty("rssBytes");
    expect(filtered[0]).not.toHaveProperty("threadCount");
  });

  it("handles aliases case-insensitively and never mutates input", () => {
    const points = samplePoints();
    const snapshot = JSON.stringify(points);
    const filtered = filterWatchPoints(points, ["CPU", "RSS"]);
    expect(JSON.stringify(points)).toBe(snapshot);
    expect(filtered[1]).toMatchObject({ cpuPercent: 20, rssBytes: 200 });
  });
});

describe("summarizeWatchPoints", () => {
  it("aggregates min/max/last and marks missing signals unavailable", () => {
    const summaries = summarizeWatchPoints(samplePoints(), ["cpu", "rss", "gc"]);
    const cpu = summaries.find((entry) => entry.signal === "cpu");
    const rss = summaries.find((entry) => entry.signal === "rss");
    const gc = summaries.find((entry) => entry.signal === "gc");
    expect(cpu).toMatchObject({ available: true, count: 3, min: 10, max: 30, last: 30 });
    expect(rss).toMatchObject({ available: true, count: 2, last: 200 });
    expect(gc).toMatchObject({ available: false, count: 0, last: undefined });
  });
});

describe("watchPointValue", () => {
  it("reads aliased signals and returns undefined for missing entries", () => {
    expect(watchPointValue({ t: 0, cpuPercent: 12 }, "cpu")).toBe(12);
    expect(watchPointValue({ t: 0, rssBytes: 99 }, "RSS")).toBe(99);
    expect(watchPointValue({ t: 0 }, "cpu")).toBeUndefined();
    expect(watchPointValue({ t: 0, cpuPercent: 1 }, "bogus")).toBeUndefined();
  });
});

describe("renderWatchSparkline", () => {
  it("renders rising trends with block characters", () => {
    const line = renderWatchSparkline([1, 2, 3, 4], 10);
    expect(line.length).toBe(4);
    expect(line).not.toContain("(unavailable)");
  });

  it("marks empty input unavailable and caps width to recent values", () => {
    expect(renderWatchSparkline([])).toBe("(unavailable)");
    const flat = renderWatchSparkline([5, 5, 5]);
    expect(flat.length).toBe(3);
    const long = renderWatchSparkline(Array.from({ length: 100 }, (_, index) => index), 30);
    expect(long.length).toBe(30);
  });
});

describe("formatWatchStatusLine", () => {
  it("shows target, elapsed/budget, points and alerts", () => {
    const line = formatWatchStatusLine({
      targetLabel: "pid=123",
      elapsedMs: 12_000,
      budgetMs: 60_000,
      points: 12,
      alerts: 1,
    });
    expect(line).toContain("pid=123");
    expect(line).toContain("12s/60s");
    expect(line).toContain("points=12");
    expect(line).toContain("alerts=1");
  });
});

describe("checkWatchPointAlerts", () => {
  it("fires only when the threshold is violated", () => {
    const fired = checkWatchPointAlerts({ t: 5, rssBytes: 2048 }, ["rss>1KB"]);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ at: 5, value: 2048 });
    expect(checkWatchPointAlerts({ t: 5, rssBytes: 10 }, ["rss>1KB"])).toHaveLength(0);
    expect(checkWatchPointAlerts({ t: 5 }, ["rss>1KB"])).toHaveLength(0);
  });
});
