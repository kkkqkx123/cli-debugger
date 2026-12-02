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
