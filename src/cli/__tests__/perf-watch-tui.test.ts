/**
 * Watch TUI CLI helper tests (no real processes, no TTY simulation)
 */

import { describe, it, expect } from "vitest";
import { buildWatchTuiLines, formatWatchTargetLabel } from "../commands/perf/shared.js";

describe("watch TUI CLI helpers", () => {
  it("formats target labels from resolved targets", () => {
    expect(formatWatchTargetLabel({ pid: 42, runtime: "unknown", source: "pid" })).toBe("pid=42");
    expect(
      formatWatchTargetLabel({ pid: 7, name: "worker", runtime: "go", source: "name" }),
    ).toBe("pid=7 worker");
  });

  it("builds status, trend and event lines", () => {
    const lines = buildWatchTuiLines({
      targetLabel: "pid=9",
      elapsedMs: 5000,
      budgetMs: 30_000,
      points: 2,
      alerts: 1,
      signals: ["cpu", "rss"],
      valuesBySignal: { cpu: [10, 20], rss: [100, 50] },
      lastBySignal: { cpu: 20, rss: 50 },
      events: ["alert rss>1B t=1000ms value=200"],
    });
    expect(lines[0]).toContain("pid=9");
    expect(lines[0]).toContain("points=2");
    expect(lines.some((line) => line.startsWith("cpu"))).toBe(true);
    expect(lines.some((line) => line.startsWith("rss"))).toBe(true);
    expect(lines.some((line) => line.includes("alert rss>1B"))).toBe(true);
  });

  it("shows unavailable signals and idle help text", () => {
    const lines = buildWatchTuiLines({
      targetLabel: "pid=9",
      elapsedMs: 0,
      budgetMs: 10_000,
      points: 0,
      alerts: 0,
      signals: ["gc"],
      valuesBySignal: { gc: [] },
      lastBySignal: { gc: undefined },
      events: [],
    });
    expect(lines.some((line) => line.includes("unavailable"))).toBe(true);
    expect(lines.some((line) => line.includes("q quit"))).toBe(true);
  });
});
