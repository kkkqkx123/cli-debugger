/**
 * Perf interactive timeline e2e (short local sampling)
 *
 * Reuses the existing watch scenario: short sampling verifies text
 * fallback, JSON Lines parseability and offline multi-signal HTML.
 * The interactive view itself gets a minimal smoke check on real points
 * without simulating terminal keys in CI.
 */

import { describe, expect, it } from "vitest";
import { runWatch } from "../../../../src/perf/observe/watch.js";
import {
  decideWatchPresentation,
  filterWatchPoints,
  renderWatchSparkline,
  summarizeWatchPoints,
} from "../../../../src/perf/observe/watch.js";
import { describeTimelineSignals, renderHtmlReport } from "../../../../src/perf/output/html.js";
import { buildWatchTuiLines } from "../../../../src/cli/commands/perf/shared.js";

describe("perf interactive timeline e2e", () => {
  it("samples short, falls back from --tui and keeps JSON Lines parseable", async () => {
    const emitted: string[] = [];
    const result = await runWatch(
      { pid: process.pid, runtime: "unknown", source: "pid" },
      {
        signals: ["cpu", "rss", "threads"],
        intervalMs: 500,
        durationMs: 1300,
        maxPoints: 10,
        onPoint: (point) => {
          emitted.push(JSON.stringify(point));
        },
      },
    );
    expect(result.points.length).toBeGreaterThanOrEqual(2);
    for (const line of emitted) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(emitted).toHaveLength(result.points.length);

    // Non-TTY execution must fall back instead of forcing interactive mode.
    expect(
      decideWatchPresentation({ tuiRequested: true, jsonLines: false, stdoutIsTTY: false, ci: false }),
    ).toBe("text");
    expect(
      decideWatchPresentation({ tuiRequested: true, jsonLines: true, stdoutIsTTY: true, ci: false }),
    ).toBe("json-lines");

    // TUI helpers work on the real sampled points without key simulation.
    const summaries = summarizeWatchPoints(result.points, ["cpu", "rss", "threads"]);
    expect(summaries.length).toBe(3);
    const filtered = filterWatchPoints(result.points, ["cpu"]);
    expect(filtered).toHaveLength(result.points.length);
    const cpuValues = result.points
      .map((point) => point.cpuPercent)
      .filter((value): value is number => typeof value === "number");
    expect(renderWatchSparkline(cpuValues).length).toBeGreaterThan(0);
    const lines = buildWatchTuiLines({
      targetLabel: `pid=${process.pid}`,
      elapsedMs: 1300,
      budgetMs: 1300,
      points: result.points.length,
      alerts: result.alerts.length,
      signals: ["cpu", "rss", "threads"],
      valuesBySignal: {
        cpu: cpuValues,
        rss: result.points
          .map((point) => point.rssBytes)
          .filter((value): value is number => typeof value === "number"),
        threads: result.points
          .map((point) => point.threadCount)
          .filter((value): value is number => typeof value === "number"),
      },
      lastBySignal: {
        cpu: cpuValues[cpuValues.length - 1],
        rss: result.points[result.points.length - 1]?.rssBytes,
        threads: result.points[result.points.length - 1]?.threadCount,
      },
      events: [],
    });
    expect(lines[0]).toContain(`pid=${process.pid}`);
  });

  it("renders offline multi-signal HTML with unavailable markers", async () => {
    const result = await runWatch(
      { pid: process.pid, runtime: "unknown", source: "pid" },
      { signals: ["cpu", "rss", "threads"], intervalMs: 500, durationMs: 1300, maxPoints: 10 },
    );
    const html = renderHtmlReport({
      target: { pid: process.pid, runtime: "unknown" },
      findings: [],
      degradations: [],
      timeline: result.points,
    });
    expect(html).toContain("<svg");
    expect(html).toContain("CPU %");
    expect(html).toContain("data-toggle=");
    expect(html).toContain("<title>t=");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    const statuses = describeTimelineSignals(result.points as never);
    expect(statuses.some((entry) => entry.available)).toBe(true);
  });

  it("labels a cpu-only timeline without faking other signals", () => {
    const html = renderHtmlReport({
      timeline: [
        { t: 0, cpuPercent: 11 },
        { t: 500, cpuPercent: 22 },
      ],
    });
    expect(html).toContain("CPU %");
    expect(html).toContain("unavailable");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });
});
