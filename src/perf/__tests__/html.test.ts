import { describe, it, expect } from "vitest";
import { renderHtmlReport } from "../output/html.js";

describe("HTML report", () => {
  it("renders a self-contained document with findings", () => {
    const html = renderHtmlReport({
      target: { pid: 42, runtime: "jvm" },
      verdict: { kind: "cpu-bound", confidence: 0.8, summary: "CPU saturated" },
      findings: [{ severity: "warning", code: "CPU_HIGH", message: "CPU above threshold" }],
      degradations: [],
    });
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("PID 42");
    expect(html).toContain("cpu-bound");
    expect(html).toContain("CPU above threshold");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });

  it("escapes untrusted content", () => {
    const html = renderHtmlReport({
      findings: [{ severity: "info", code: "X", message: "<script>alert(1)</script>" }],
    });
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  it("draws a timeline chart for multiple points", () => {
    const html = renderHtmlReport({
      timeline: [
        { t: 0, cpuPercent: 10, rssBytes: 100 },
        { t: 1000, cpuPercent: 30, rssBytes: 200 },
      ],
    });
    expect(html).toContain("<svg");
    expect(html).toContain("CPU %");
  });
});
