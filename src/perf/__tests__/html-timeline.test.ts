/**
 * Interactive HTML timeline unit tests
 *
 * Covers multi-signal rendering, legend toggles, hover values and
 * missing-signal labelling with in-memory timelines only.
 */

import { describe, it, expect } from "vitest";
import { describeTimelineSignals, renderHtmlReport, TIMELINE_SIGNAL_DEFS } from "../output/html.js";

describe("interactive HTML timeline", () => {
  it("exposes all numeric signals including threads, GC and IO", () => {
    const fields = TIMELINE_SIGNAL_DEFS.map((entry) => entry.field);
    expect(fields).toContain("cpuPercent");
    expect(fields).toContain("rssBytes");
    expect(fields).toContain("threadCount");
    expect(fields).toContain("gcPauseMs");
    expect(fields).toContain("ioReadBytes");
    expect(fields).toContain("ioWriteBytes");
  });

  it("renders a combined chart with legend toggles and hover titles", () => {
    const html = renderHtmlReport({
      timeline: [
        { t: 0, cpuPercent: 10, rssBytes: 100, threadCount: 2, gcPauseMs: 1, ioReadBytes: 10, ioWriteBytes: 20 },
        { t: 1000, cpuPercent: 30, rssBytes: 200, threadCount: 4, gcPauseMs: 5, ioReadBytes: 30, ioWriteBytes: 40 },
      ],
    });
    expect(html).toContain("<svg");
    expect(html).toContain("CPU %");
    expect(html).toContain("Threads");
    expect(html).toContain("GC pause ms");
    expect(html).toContain("IO read bytes");
    expect(html).toContain("data-toggle=\"series-cpuPercent\"");
    expect(html).toContain("data-toggle=\"series-threadCount\"");
    expect(html).toContain("<title>t=0ms");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });

  it("marks missing signals unavailable instead of zero-filling", () => {
    const html = renderHtmlReport({
      timeline: [
        { t: 0, cpuPercent: 10 },
        { t: 1000, cpuPercent: 20 },
      ],
    });
    expect(html).toContain("Threads");
    expect(html).toContain("unavailable");
    expect(html).toContain("series-cpuPercent");
    expect(html).not.toContain("series-threadCount\" data");
    const statuses = describeTimelineSignals([
      { t: 0, cpuPercent: 10 },
      { t: 1000, cpuPercent: 20 },
    ]);
    const threads = statuses.find((entry) => entry.def.field === "threadCount");
    expect(threads?.available).toBe(false);
    expect(threads?.count).toBe(0);
  });

  it("groups signals with per-signal detail below the overview", () => {
    const html = renderHtmlReport({
      timeline: [
        { t: 0, cpuPercent: 5, rssBytes: 50 },
        { t: 1000, cpuPercent: 15, rssBytes: 150 },
      ],
    });
    expect(html).toContain("Timeline");
    expect(html).toContain("signal-group");
    expect(html).toContain("RSS bytes");
    expect(html).toContain("<table>");
  });

  it("keeps the document offline with a single inline interaction script", () => {
    const html = renderHtmlReport({
      timeline: [
        { t: 0, cpuPercent: 1, rssBytes: 2 },
        { t: 1000, cpuPercent: 3, rssBytes: 4 },
      ],
    });
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("<script>");
    expect(html).not.toContain("src=\"");
    expect(html).not.toContain("href=\"http");
  });

  it("escapes untrusted timeline-adjacent content", () => {
    const html = renderHtmlReport({
      target: { pid: 7, runtime: "<img>" },
      timeline: [
        { t: 0, cpuPercent: 1, rssBytes: 2 },
        { t: 1000, cpuPercent: 3, rssBytes: 4 },
      ],
      findings: [{ severity: "info", code: "X", message: "<script>alert(1)</script>" }],
    });
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  });
});
