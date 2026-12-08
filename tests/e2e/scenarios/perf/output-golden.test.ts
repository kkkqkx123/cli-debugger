/**
 * Output fixtures driven by committed inputs (renderer integration)
 *
 * Covers Markdown, JSON and HTML consistency plus persistence.
 * Live shape against actual samplers is covered by
 * output-real-toolchain.test.ts; this file pins renderer behavior only.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { renderResultMarkdown } from "../../../../src/perf/output/markdown/index.js";
import { describeTimelineSignals, renderHtmlReport } from "../../../../src/perf/output/html.js";
import { PerfReporter } from "../../../../src/perf/output/report.js";
import { loadExpected, loadFixture } from "../../fixtures/output/helpers.js";

describe("perf output fixtures (integration)", () => {
  let dir: string;
  const expected = loadExpected();

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "perf-output-e2e-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("renders the cpu-bound fixture consistently", () => {
    const input = loadFixture("checkup-cpu-bound.json");
    const spec = expected["cpuBound"] as Record<string, string[]>;
    const markdown = renderResultMarkdown("checkup", input);
    const html = renderHtmlReport(input);
    const reporter = new PerfReporter({ config: { redact: false } });
    const parsed = JSON.parse(reporter.toJson(input)) as { findings: unknown[] };
    expect(parsed.findings).toHaveLength(1);
    for (const text of spec["markdownMustContain"] ?? []) {
      expect(markdown).toContain(text);
    }
    for (const text of spec["htmlMustContain"] ?? []) {
      expect(html).toContain(text);
    }
    for (const text of spec["mustNotContain"] ?? []) {
      expect(markdown).not.toContain(text);
      expect(html).not.toContain(text);
    }
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    const statuses = describeTimelineSignals(input["timeline"] as never);
    expect(statuses.some((entry) => entry.available)).toBe(true);
  });

  it("short circuits the healthy fixture when requested", () => {
    const input = loadFixture("checkup-healthy-empty.json");
    const spec = expected["healthyEmpty"] as Record<string, string[]>;
    const normal = renderResultMarkdown("checkup", input);
    for (const text of spec["markdownMustContain"] ?? []) {
      expect(normal).toContain(text);
    }
    const short = renderResultMarkdown("checkup", input, { successShortCircuit: true });
    for (const text of spec["shortCircuitMustContain"] ?? []) {
      expect(short).toContain(text);
    }
  });

  it("redacts secrets in every artifact and keeps JSON parseable", async () => {
    const input = loadFixture("checkup-secrets.json");
    const spec = expected["secrets"] as Record<string, string[]>;
    const reporter = new PerfReporter({ config: { outputDir: dir } });
    const json = reporter.toJson(input);
    const markdown = renderResultMarkdown("checkup", input);
    const html = renderHtmlReport(input);
    expect(() => JSON.parse(json)).not.toThrow();
    for (const text of spec["mustContainRedacted"] ?? []) {
      expect(json).toContain(text);
      expect(markdown).toContain(text);
      expect(html).toContain(text);
    }
    for (const text of spec["mustNotContain"] ?? []) {
      expect(json).not.toContain(text);
      expect(markdown).not.toContain(text);
      expect(html).not.toContain(text);
    }
    for (const text of spec["htmlOfflineForbid"] ?? []) {
      expect(html).not.toContain(text);
    }
    const saved = await reporter.save(input, { name: "e2e.json", format: "json" });
    expect(saved.bytes).toBeGreaterThan(0);
    const raw = await fs.readFile(saved.file, "utf8");
    expect(() => JSON.parse(raw)).not.toThrow();
    expect(raw).toContain("[redacted]");
  });
});
