/**
 * Perf output integration (fixture-driven, not e2e)
 *
 * Uses hand-written inputs to pin renderer consistency across
 * JSON, Markdown and HTML. Live shape against actual samplers is
 * covered by output-real-toolchain.test.ts and daemon-e2e output tests.
 */

import { describe, expect, it } from "vitest";
import { renderResultMarkdown } from "../../../../src/perf/output/markdown/index.js";
import { renderHtmlReport } from "../../../../src/perf/output/html.js";
import { PerfReporter } from "../../../../src/perf/output/report.js";

describe("perf format contract (integration)", () => {
  it("keeps JSON, Markdown and HTML consistent", () => {
    const result = {
      target: { pid: 42, runtime: "jvm" },
      verdict: { kind: "cpu-bound", confidence: 0.8, summary: "CPU saturated" },
      findings: [{ severity: "warning", code: "CPU_HIGH", message: "CPU above threshold" }],
      degradations: [],
      timeline: [
        { t: 0, cpuPercent: 10 },
        { t: 1000, cpuPercent: 20 },
      ],
    };
    const reporter = new PerfReporter({ config: { redact: false } });
    const json = JSON.parse(reporter.toJson(result)) as { findings: unknown[] };
    const markdown = renderResultMarkdown("checkup", result);
    const html = renderHtmlReport(result);
    expect(json.findings).toHaveLength(1);
    expect(markdown).toContain("CPU_HIGH");
    expect(markdown).toContain("## Appendix");
    expect(html).toContain("CPU_HIGH");
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
  });
});
