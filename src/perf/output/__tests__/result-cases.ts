/**
 * Shared perf result cases
 *
 * Deterministic perf payloads for Markdown, HTML and bundle tests.
 */

/** Minimal healthy result without findings */
export function healthyResult(): Record<string, unknown> {
  return {
    target: { pid: 42, runtime: "jvm" },
    verdict: { kind: "healthy", confidence: 0.6, summary: "ok" },
    findings: [],
    degradations: [],
  };
}

/** Result carrying secrets that must not leak into rendered output */
export function sensitiveResult(): Record<string, unknown> {
  return {
    target: { pid: 7, runtime: "jvm" },
    jdbcUrl: "jdbc:mysql://db/app?password=s3cret-value",
    findings: [
      { severity: "warning", code: "CPU_HIGH", message: "token abc123 exceeded" },
    ],
    degradations: [],
  };
}

/** Result with every named-array section populated */
export function fullSectionsResult(): Record<string, unknown> {
  return {
    target: { pid: 99, runtime: "native" },
    verdict: { kind: "cpu-bound", confidence: 0.9, summary: "CPU saturated" },
    findings: [{ severity: "warning", code: "CPU_HIGH", message: "CPU above threshold" }],
    degradations: [{ capability: "jfr", reason: "JMX unreachable", suggestion: "check port" }],
    hotSpots: [
      { symbol: "fnA", percentage: 42 },
      { symbol: "fnB", percentage: 11 },
    ],
    nextActions: [{ reason: "drill down", command: "dap perf run cpu.profile --pid 99" }],
    checks: [{ status: "ok", name: "tool", detail: "present", fix: "-" }],
    tools: [{ name: "perf", available: true, path: "/usr/bin/perf" }],
    timeline: [
      { t: 0, cpuPercent: 10, rssBytes: 100 },
      { t: 1000, cpuPercent: 30, rssBytes: 200 },
    ],
  };
}

/** Trend rows covering ok, missing and not-applicable states */
export function trendRows(): Array<{
  runId: string;
  createdAt: string;
  runtime?: string;
  display: string;
  raw: number | undefined;
  status: "ok" | "missing" | "notApplicable";
}> {
  return [
    { runId: "a", createdAt: "t1", runtime: "jvm", display: "1.0 KiB", raw: 1024, status: "ok" },
    { runId: "b", createdAt: "t2", display: "n/a", raw: undefined, status: "missing" },
    { runId: "c", createdAt: "t3", display: "n/a", raw: 10, status: "notApplicable" },
  ];
}
