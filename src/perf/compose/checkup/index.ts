/**
 * performanceCheckup — cross-runtime performancecheckup
 *
 * Dispatches memory / thread / GC / CPU collection by PerfTarget.runtime,
 * records degradations for skipped sections and evaluates the shared
 * Finding rule engine.
 */

import type { CheckupReport, Degradation, PerfTarget } from "../../types/index.js";
import { resolveRuntimeProvider } from "../../runtime/index.js";
import { evaluateRules } from "../rules.js";

import { collectCpu, collectGo, collectJvm, collectNative, collectNode, collectPython, collectFromProvider } from "./collect.js";
import { buildRuleContext, degradation } from "./context.js";
import type { CheckupDeps, CheckupOptions } from "./context.js";

export type { CheckupDeps, CheckupOptions } from "./context.js";

export async function performanceCheckup(
  target: PerfTarget,
  options: CheckupOptions = {},
  deps: CheckupDeps = {},
): Promise<CheckupReport> {
  const config = deps.config ?? {};
  const runner = deps.runner;
  const degradations: Degradation[] = [];
  const report: CheckupReport = {
    target,
    generatedAt: new Date(),
    sections: {
      process: {
        pid: target.pid,
        runtime: target.runtime,
        cpuPercent: 0,
        rssBytes: 0,
        threadCount: 0,
      },
    },
    findings: [],
    degradations,
  };

  const { SystemProbe } = await import("../../analysis/system.js");
  const probe = new SystemProbe({ config });
  try {
    report.sections.process = await probe.snapshot(target);
  } catch (error) {
    degradations.push(
      degradation(
        "process",
        error instanceof Error ? error.message : "Process snapshot failed",
        "Verify the PID exists and is accessible.",
      ),
    );
  }
  try {
    report.sections.system = await probe.system();
  } catch (error) {
    degradations.push(
      degradation(
        "system",
        error instanceof Error ? error.message : "System snapshot failed",
      ),
    );
  }

  const provider = resolveRuntimeProvider(target.runtime);
  const legacyRuntime =
    target.runtime === "jvm" ||
    target.runtime === "go" ||
    target.runtime === "python" ||
    target.runtime === "js";

  if (provider !== undefined && !legacyRuntime) {
    await collectFromProvider(report, degradations, target, options, config, provider, runner);
  } else if (target.runtime === "jvm") {
    await collectJvm(report, degradations, target, options, config, runner);
  } else if (target.runtime === "go") {
    await collectGo(report, degradations, target, options, config, runner);
  } else if (target.runtime === "python") {
    await collectPython(report, degradations, target, options, config, runner);
  } else if (target.runtime === "js") {
    await collectNode(report, degradations, target, options, config);
  } else {
    await collectNative(report, degradations, target, options, config, runner);
  }

  if (
    provider === undefined &&
    target.runtime !== "jvm" &&
    options.includeCpuProfile === true
  ) {
    await collectCpu(report, degradations, target, options, config, runner);
  }

  const context = buildRuleContext(report);
  report.findings = evaluateRules(context, options.ruleOverrides);

  if (options.outputFile !== undefined) {
    const { PerfReporter } = await import("../../output/report.js");
    const reporter = new PerfReporter({ config });
    const format = options.format ?? "json";
    await reporter.save(report, { name: options.outputFile, format });
  }

  return report;
}
