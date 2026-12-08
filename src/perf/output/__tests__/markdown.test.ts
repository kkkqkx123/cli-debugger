import { describe, it, expect } from "vitest";
import {
  buildAgentManifest,
  renderAgentManifestMarkdown,
  renderCapabilityListMarkdown,
  renderResultMarkdown,
} from "../markdown/index.js";
import { PERF_CAPABILITIES } from "../../catalog/index.js";
import { PerfReporter } from "../report.js";

describe("perf markdown rendering", () => {
  it("renders findings, degradations and next actions", () => {
    const output = renderResultMarkdown("diagnose", {
      target: { pid: 3421, runtime: "jvm" },
      verdict: { kind: "cpu-bound", confidence: 0.82, summary: "CPU is saturated" },
      findings: [{ severity: "warning", code: "CPU_HIGH", message: "CPU above threshold" }],
      degradations: [{ capability: "jfr", reason: "JMX unreachable", suggestion: "check port" }],
      nextActions: [{ reason: "drill down", command: "dap perf run cpu.profile --pid 3421" }],
    });
    expect(output).toContain("# perf diagnose");
    expect(output).toContain("| warning | CPU_HIGH | CPU above threshold |");
    expect(output).toContain("JMX unreachable");
    expect(output).toContain("dap perf run cpu.profile --pid 3421");
    expect(output).toContain("## Appendix");
  });

  it("preserves large appendix data without silent truncation", () => {
    const big = "x".repeat(6000);
    const output = renderResultMarkdown("checkup", { sections: { big } });
    expect(output).toContain(big);
  });

  it("renders top-N tables with truncation markers", () => {
    const hotSpots = Array.from({ length: 25 }, (_, index) => ({
      symbol: `fn${index}`,
      percentage: index,
    }));
    const output = renderResultMarkdown("cpu.profile", { hotSpots }, { top: 10 });
    expect(output).toContain("fn0");
    expect(output).toContain("… 15 more (see appendix)");
  });

  it("renders the capability catalog", () => {
    const output = renderCapabilityListMarkdown(PERF_CAPABILITIES);
    expect(output).toContain("`cpu.profile`");
    expect(output).toContain("`doctor`");
    expect(output).toContain("## diagnostics");
  });

  it("builds and renders the agent manifest", () => {
    const manifest = buildAgentManifest(PERF_CAPABILITIES);
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.exitCodes.some((entry) => entry.code === 5)).toBe(true);
    const output = renderAgentManifestMarkdown(manifest);
    expect(output).toContain("# perf agent manifest");
    expect(output).toContain("### `cpu.profile`");
  });
});

describe("PerfReporter markdown", () => {
  it("no longer truncates long sections", () => {
    const big = "y".repeat(6000);
    const reporter = new PerfReporter({ config: { redact: false } });
    const output = reporter.toMarkdown({ sections: { big } });
    expect(output).toContain(big);
  });
});

describe("Markdown verbosity and short circuit", () => {
  it("keeps full output by default", () => {
    const output = renderResultMarkdown("checkup", {
      target: { pid: 1, runtime: "jvm" },
      hotSpots: [{ symbol: "fn", percentage: 9 }],
      nextActions: [{ reason: "r", command: "run" }],
    });
    expect(output).toContain("CPU hot spots");
    expect(output).toContain("Next actions");
  });

  it("collapses to verdict plus problems in minimal mode", () => {
    const value = {
      target: { pid: 1, runtime: "jvm" },
      verdict: { kind: "bad", confidence: 0.7, summary: "slow" },
      findings: [{ severity: "warning", code: "C", message: "m" }],
      hotSpots: [{ symbol: "fn", percentage: 9 }],
      nextActions: [{ reason: "r", command: "run" }],
    };
    const output = renderResultMarkdown("checkup", value, { verbosity: "minimal" });
    expect(output).toContain("bad");
    expect(output).toContain("Findings");
    expect(output).not.toContain("CPU hot spots");
    expect(output).not.toContain("Next actions");
    expect(output).toContain("## Appendix");
  });

  it("short circuits empty results only when requested", () => {
    const value = { target: { pid: 1, runtime: "jvm" }, findings: [], degradations: [] };
    const normal = renderResultMarkdown("checkup", value);
    expect(normal).not.toBe("# perf checkup\n\nno issues found\n");
    const short = renderResultMarkdown("checkup", value, { successShortCircuit: true });
    expect(short).toContain("no issues found");
    const custom = renderResultMarkdown("checkup", value, {
      successShortCircuit: true,
      shortCircuitMessage: "all clear",
    });
    expect(custom).toContain("all clear");
    const withProblem = renderResultMarkdown(
      "checkup",
      { findings: [{ severity: "warning", code: "C", message: "m" }] },
      { successShortCircuit: true },
    );
    expect(withProblem).not.toContain("no issues found");
  });
});
