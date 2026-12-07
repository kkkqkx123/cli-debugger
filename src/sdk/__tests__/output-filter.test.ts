/**
 * Tests for OutputCollector agent filtering
 */

import { describe, it, expect } from "vitest";
import { OutputCollector } from "../output.js";

describe("OutputCollector filtering", () => {
  it("should filter by pattern and stream", () => {
    const collector = new OutputCollector();
    collector.push("hello world", "stdout");
    collector.push("boom failed", "stderr");
    expect(collector.query({ pattern: "hello" })).toHaveLength(1);
    expect(collector.query({ stream: "stderr" })).toHaveLength(1);
  });

  it("should strip ANSI and truncate long lines", () => {
    const collector = new OutputCollector();
    collector.push("\x1b[31mred\x1b[0m text", "stdout");
    const stripped = collector.query({ stripAnsi: true });
    expect(stripped[0]!.text).toBe("red text");
    const truncated = collector.query({ maxLength: 3 });
    expect(truncated[0]!.text).toContain("truncated");
  });

  it("should summarize buffered output", () => {
    const collector = new OutputCollector();
    collector.push("out", "stdout");
    collector.push("err", "stderr");
    const summary = collector.summary();
    expect(summary.lines).toBe(2);
    expect(summary.stdout).toBe(1);
    expect(summary.stderr).toBe(1);
    expect(summary.last).toBe("err");
  });

  it("should redact credentials unless disabled", () => {
    const collector = new OutputCollector();
    collector.push("connect ?password=hunter2 ok", "stdout");
    expect(collector.query()[0]!.text).toContain("password=[redacted]");
    expect(collector.query()[0]!.text).not.toContain("hunter2");
    expect(collector.query({ redact: false })[0]!.text).toContain("hunter2");
  });
});
