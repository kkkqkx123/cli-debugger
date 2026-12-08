/**
 * PerfReporter persistence tests with real temp directories
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PerfReporter } from "../report.js";
import { healthyResult, sensitiveResult } from "./result-cases.js";

describe("PerfReporter persistence", () => {
  let dir: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "perf-report-save-"));
    previousHome = process.env["HOME"];
  });

  afterEach(async () => {
    if (previousHome === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = previousHome;
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("saves JSON and Markdown with redaction by default", async () => {
    process.env["HOME"] = "/home/test-user";
    const reporter = new PerfReporter({ config: { outputDir: dir } });
    const payload = {
      target: { pid: 7, runtime: "jvm" },
      sections: { jdbcUrl: "jdbc:mysql://db/app?password=s3cret-value" },
      findings: [{ severity: "warning", code: "CPU_HIGH", message: "check token=abc123 now" }],
    };
    const savedJson = await reporter.save(payload, { name: "r.json", format: "json" });
    expect(savedJson.bytes).toBeGreaterThan(0);
    const rawJson = await fs.readFile(savedJson.file, "utf8");
    expect(rawJson).toContain("[redacted]");
    expect(rawJson).not.toContain("s3cret-value");
    expect(() => JSON.parse(rawJson)).not.toThrow();

    const savedMd = await reporter.save(payload, { name: "r.md", format: "markdown" });
    const rawMd = await fs.readFile(savedMd.file, "utf8");
    expect(rawMd).toContain("[redacted]");
    expect(rawMd).toContain("## Findings");
  });

  it("keeps secrets when redaction is disabled", async () => {
    const reporter = new PerfReporter({ config: { outputDir: dir } });
    const saved = await reporter.save(sensitiveResult(), {
      name: "plain.json",
      format: "json",
      redact: false,
    });
    const raw = await fs.readFile(saved.file, "utf8");
    expect(raw).toContain("s3cret-value");
  });

  it("saves folded stacks for flame input", async () => {
    const reporter = new PerfReporter({ config: { outputDir: dir } });
    const saved = await reporter.saveFolded(
      { foldedStacks: ["a;b 10", "a;c 5"] },
      "stacks.folded",
    );
    expect(saved.file.endsWith("stacks.folded")).toBe(true);
    const raw = await fs.readFile(saved.file, "utf8");
    expect(raw).toBe("a;b 10\na;c 5\n");
  });

  it("renders healthy results without truncation", async () => {
    const reporter = new PerfReporter({ config: { redact: false } });
    expect(reporter.toJson(healthyResult())).toContain("healthy");
    expect(reporter.toMarkdown(healthyResult())).toContain("# Performance Report");
  });
});
