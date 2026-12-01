import { describe, it, expect } from "vitest";
import { nextActionsFor } from "../diagnostics/actions.js";
import { listScenarios, resolveScenario } from "../diagnostics/scenarios.js";
import type { PerfTarget } from "../types.js";

const target: PerfTarget = { pid: 42, runtime: "jvm", source: "pid" };

describe("diagnose scenarios", () => {
  it("defaults to auto and lists all scenarios", () => {
    expect(resolveScenario(undefined).name).toBe("auto");
    expect(listScenarios()).toContain("memory-leak");
    expect(listScenarios()).toContain("gc-pause");
  });

  it("rejects unknown scenarios", () => {
    expect(() => resolveScenario("nope")).toThrow(/Unknown scenario/);
  });
});

describe("diagnose next actions", () => {
  it("maps heap findings to mem.diff", () => {
    const actions = nextActionsFor(
      [{ severity: "warning", code: "HEAP_USED_HIGH", message: "high" }],
      target,
    );
    expect(actions[0]?.command).toBe("dap perf run mem.diff --pid 42 --interval 10000");
  });

  it("maps GC findings to jfr for JVM targets", () => {
    const actions = nextActionsFor(
      [{ severity: "warning", code: "GC_PAUSE_PERCENT_HIGH", message: "slow" }],
      target,
    );
    expect(actions.some((action) => action.command.includes("gc.jfr"))).toBe(true);
  });

  it("falls back to a CPU profile when there are no findings", () => {
    const actions = nextActionsFor([], target);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.command).toContain("cpu.profile");
  });
});
