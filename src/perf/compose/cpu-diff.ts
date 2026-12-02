/**
 * cpuDiff composition — CPU regression comparison
 *
 * Compares two CpuProfile snapshots symbol by symbol and reports added,
 * removed and shifted hot spots plus a CPU_REGRESSION finding.
 */

import type { CpuDiffResult, CpuProfile, Finding } from "../types/index.js";

/** Options for cpuDiff */
export interface CpuDiffOptions {
  top?: number;
  minDeltaPercent?: number;
}

/** Compare baseline and current CPU profiles */
export function cpuDiff(
  baseline: CpuProfile,
  current: CpuProfile,
  options: CpuDiffOptions = {},
): CpuDiffResult {
  const top = options.top ?? 20;
  const minDelta = options.minDeltaPercent ?? 1;
  const baseBySymbol = new Map(baseline.hotSpots.map((entry) => [entry.symbol, entry.percentage]));
  const currentBySymbol = new Map(current.hotSpots.map((entry) => [entry.symbol, entry.percentage]));

  const added: CpuDiffResult["added"] = [];
  const removed: CpuDiffResult["removed"] = [];
  const changed: CpuDiffResult["changed"] = [];

  for (const [symbol, currentPercent] of currentBySymbol) {
    const baselinePercent = baseBySymbol.get(symbol);
    if (baselinePercent === undefined) {
      if (currentPercent >= minDelta) {
        added.push({ symbol, currentPercent });
      }
    } else {
      const deltaPercent = currentPercent - baselinePercent;
      if (Math.abs(deltaPercent) >= minDelta) {
        changed.push({ symbol, deltaPercent });
      }
    }
  }
  for (const [symbol, baselinePercent] of baseBySymbol) {
    if (!currentBySymbol.has(symbol) && baselinePercent >= minDelta) {
      removed.push({ symbol, baselinePercent });
    }
  }

  changed.sort((a, b) => Math.abs(b.deltaPercent) - Math.abs(a.deltaPercent));
  const findings: Finding[] = [];
  const worst = changed[0];
  if (worst !== undefined && worst.deltaPercent > 5) {
    findings.push({
      severity: "warning",
      code: "CPU_REGRESSION",
      message: `CPU share of ${worst.symbol} grew by ${worst.deltaPercent.toFixed(1)}%`,
    });
  }
  if (added.length > 0) {
    findings.push({
      severity: "info",
      code: "CPU_NEW_HOTSPOT",
      message: `${added.length} new hot spot(s) appeared`,
      detail: added.slice(0, 5).map((entry) => entry.symbol).join(", "),
    });
  }

  return {
    added: added.slice(0, top),
    removed: removed.slice(0, top),
    changed: changed.slice(0, top),
    findings,
  };
}
