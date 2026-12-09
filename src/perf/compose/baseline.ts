/**
 * baselineCompare composition — capture and diff performance baselines
 *
 * Captures a CheckupReport section snapshot to a file, or diffs the
 * current sections against a stored baseline (CPU / memory / GC deltas).
 */

import fs from "node:fs/promises";
import type { PerfComposeDeps } from "./deps.js";
import type { BaselineResult, CheckupReport, PerfTarget } from "../types/index.js";
import { cpuDiff } from "./cpu-diff.js";

/** Options for baselineCompare */
export interface BaselineComposeOptions {
  capture?: "full" | "cpu" | "memory" | "gc" | "system";
  baselineFile?: string;
  outputFile?: string;
  cpuDurationMs?: number;
}

/** Capture or compare a performance baseline */
export async function baselineCompare(
  target: PerfTarget,
  options: BaselineComposeOptions = {},
  deps: PerfComposeDeps = {},
): Promise<BaselineResult> {
  const config = deps.config ?? {};
  const runner = deps.runner;
  const { performanceCheckup } = await import("./checkup/index.js");
  const current = (
    await performanceCheckup(
      target,
      {
        cpuDurationMs: options.cpuDurationMs ?? 3000,
        includeCpuProfile: options.capture === undefined || options.capture === "full" || options.capture === "cpu",
      },
      { config, ...(runner === undefined ? {} : { runner }) },
    )
  ).sections;

  let baseline: CheckupReport["sections"] | undefined;
  if (options.baselineFile !== undefined) {
    const content = await fs.readFile(options.baselineFile, "utf8");
    const document = JSON.parse(content) as { sections?: CheckupReport["sections"] };
    baseline = document.sections;
  }

  const result: BaselineResult = {
    capturedAt: new Date(),
    current,
    ...(baseline === undefined ? {} : { baseline }),
    findings: [],
  };

  if (baseline !== undefined) {
    if (baseline.cpu !== undefined && current.cpu !== undefined) {
      result.diff = {
        ...(result.diff ?? {}),
        cpu: cpuDiff(baseline.cpu, current.cpu),
      };
    }
    const baseRss = baseline.process?.rssBytes ?? 0;
    const currentRss = current.process?.rssBytes ?? 0;
    const baseCpu = baseline.process?.cpuPercent ?? 0;
    const nowCpu = current.process?.cpuPercent ?? 0;
    result.diff = {
      ...(result.diff ?? {}),
      system: { rssDeltaBytes: currentRss - baseRss, cpuDeltaPercent: nowCpu - baseCpu },
    };
    if (currentRss - baseRss > 100 * 1024 * 1024) {
      result.findings.push({
        severity: "warning",
        code: "MEMORY_GROWTH_FAST",
        message: `RSS grew by ${currentRss - baseRss} bytes since baseline`,
      });
    }
  }

  if (options.outputFile !== undefined) {
    await fs.writeFile(
      options.outputFile,
      JSON.stringify({ capturedAt: result.capturedAt, sections: current }, null, 2),
      "utf8",
    );
  }

  return result;
}
