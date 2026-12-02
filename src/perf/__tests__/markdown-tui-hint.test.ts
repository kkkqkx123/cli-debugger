/**
 * Markdown TUI hint unit tests
 */

import { describe, it, expect } from "vitest";
import {
  renderResultMarkdown,
  renderTrendMarkdown,
  WATCH_TUI_HINT,
} from "../output/markdown.js";

describe("markdown TUI hint", () => {
  it("mentions --tui for watch-like results without changing structure", () => {
    const output = renderResultMarkdown("watch", {
      points: [{ t: 0 }],
      alerts: [],
    });
    expect(output).toContain("--tui");
    expect(output).toContain("## Appendix");
  });

  it("omits the hint for unrelated results", () => {
    const output = renderResultMarkdown("diagnose", {
      target: { pid: 1, runtime: "jvm" },
    });
    expect(output).not.toContain("--tui");
  });

  it("adds the hint to trend output", () => {
    const output = renderTrendMarkdown(
      "rss",
      [{ runId: "a", createdAt: "now", display: "1 MiB", raw: 1024, status: "ok" }],
      { direction: "up", changeRate: 1, missing: 0 },
    );
    expect(output).toContain(WATCH_TUI_HINT);
  });
});
