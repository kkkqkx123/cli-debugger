/**
 * Tests for the shared format core
 *
 * Focus on the cross-surface guarantees: JDBC/credential redaction parity,
 * truncation boundaries, summary shape and table alignment.
 */

import { describe, it, expect } from "vitest";
import {
  truncateValue,
  truncateLines,
  normalizeLimit,
  matchesPattern,
  isSensitiveKey,
  redactContent,
  redactValue,
  summarizeContext,
} from "../index.js";
import { buildGridTable, renderMarkdownTable } from "../table.js";

describe("format-core redaction", () => {
  it("redacts jdbc connection-string passwords", () => {
    const out = redactContent("jdbc:mysql://db/app?user=a&password=s3cret");
    expect(out).toContain("password=[redacted]");
    expect(out).not.toContain("s3cret");
  });

  it("redacts credential query fragments", () => {
    const out = redactContent("connect ?token=abc123 done");
    expect(out).not.toContain("abc123");
    expect(out).toContain("[redacted]");
  });

  it("redacts sensitive object keys recursively while keeping shape", () => {
    const out = redactValue({
      dbPassword: "x",
      nested: { apiKey: "y" },
      keep: "v",
    }) as Record<string, unknown>;
    expect(out["dbPassword"]).toBe("[redacted]");
    expect((out["nested"] as Record<string, unknown>)["apiKey"]).toBe(
      "[redacted]",
    );
    expect(out["keep"]).toBe("v");
  });

  it("detects sensitive keys", () => {
    expect(isSensitiveKey("apiKey")).toBe(true);
    expect(isSensitiveKey("dbPassword")).toBe(true);
    expect(isSensitiveKey("count")).toBe(false);
  });
});

describe("format-core truncation", () => {
  it("truncates long values with a marker", () => {
    const out = truncateValue("x".repeat(20), 5);
    expect(out.startsWith("xxxxx")).toBe(true);
    expect(out).toContain("truncated");
  });

  it("keeps head and tail when truncating lines", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `l${i}`);
    const out = truncateLines(lines, 4);
    expect(out[0]).toBe("l0");
    expect(out).toContain("... [6 lines omitted]");
    expect(out[out.length - 1]).toBe("l9");
  });

  it("normalizes limits and matches patterns", () => {
    expect(normalizeLimit(undefined, 7)).toBe(7);
    expect(normalizeLimit(-3, 7)).toBe(0);
    expect(normalizeLimit(2.9, 7)).toBe(2);
    expect(matchesPattern("hello", undefined)).toBe(true);
    expect(matchesPattern("hello", "ell")).toBe(true);
    expect(matchesPattern("hello", "zzz")).toBe(false);
  });
});

describe("format-core summary", () => {
  it("builds a one-line summary with top frame and breakpoint ids", () => {
    const out = summarizeContext({
      thread: { id: "1", isSuspended: true },
      location: { file: "App.java", line: 42 },
      stack: [{ method: "App.main", location: "App.java", line: 42 }],
      breakpoints: [{ id: "bp-1" }],
    });
    expect(out).toContain("paused");
    expect(out).toContain("App.java:42");
    expect(out).toContain("top=App.main@App.java:42");
    expect(out).toContain("breakpointIds=bp-1");
  });
});

describe("format-core tables", () => {
  it("aligns a plain-text grid", () => {
    const grid = buildGridTable(["Name", "Value"], [["count", "42"]]);
    expect(grid.headerLine).toBe("Name  | Value");
    expect(grid.separator).toContain("-+-");
    expect(grid.bodyLines[0]).toContain("count | 42");
  });

  it("renders a markdown table", () => {
    const lines = renderMarkdownTable(["a", "b"], [["1", "2"]]);
    expect(lines[0]).toBe("| a | b |");
    expect(lines[1]).toBe("| --- | --- |");
    expect(lines[2]).toBe("| 1 | 2 |");
  });
});
