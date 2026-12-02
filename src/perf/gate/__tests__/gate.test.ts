import { describe, it, expect } from "vitest";
import { evaluateGate, extractMetrics, parseThreshold } from "../../gate.js";

describe("perf gate", () => {
  it("parses percent, byte and time thresholds", () => {
    expect(parseThreshold("cpu", "10%")).toEqual({ metric: "cpu", value: 10, unit: "%" });
    expect(parseThreshold("rss", "20MB").value).toBe(20 * 1024 * 1024);
    expect(parseThreshold("gcPause", "50ms").value).toBe(50);
    expect(parseThreshold("gcPause", "1s").value).toBe(1000);
  });

  it("rejects unsupported units", () => {
    expect(() => parseThreshold("cpu", "10MB")).toThrow();
    expect(() => parseThreshold("rss", "10%")).toThrow();
  });

  it("extracts process metrics from a checkup report", () => {
    const metrics = extractMetrics({
      sections: { process: { cpuPercent: 12.5, rssBytes: 1024, threadCount: 8 } },
    });
    expect(metrics).toEqual({ cpu: 12.5, rss: 1024, threads: 8 });
  });

  it("fails when a metric regresses beyond its threshold", () => {
    const baseline = { sections: { process: { cpuPercent: 10, rssBytes: 1000 } } };
    const current = { sections: { process: { cpuPercent: 30, rssBytes: 1000 } } };
    const result = evaluateGate(baseline, current, [parseThreshold("cpu", "10%")], {
      baselineRunId: "a",
      currentRunId: "b",
    });
    expect(result.pass).toBe(false);
    expect(result.violations[0]?.code).toBe("GATE_CPU_REGRESSION");
  });

  it("passes when regressions are within thresholds", () => {
    const baseline = { sections: { process: { cpuPercent: 10 } } };
    const current = { sections: { process: { cpuPercent: 15 } } };
    const result = evaluateGate(baseline, current, [parseThreshold("cpu", "10%")], {
      baselineRunId: "a",
      currentRunId: "b",
    });
    expect(result.pass).toBe(true);
  });
});
