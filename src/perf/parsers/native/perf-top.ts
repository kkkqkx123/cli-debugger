/**
 * perf top --stdio output parser
 *
 * `perf top --stdio` prints one row per sampled symbol:
 *
 *   12.34%  [kernel]      [k] _raw_spin_lock
 *    5.00%  libc.so.6     [.] __memmove_avx_unaligned
 *    1.20%  ./app         [.] compute
 *
 * Rows are folded into CpuProfile hotSpots plus a synthetic folded-stack
 * list (one weighted line per hotspot) so downstream flame rendering works.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CpuProfile } from "../../types/index.js";

/** `<percent>%<rest>` row. Rest may include a library column and a `[x]` tag. */
const TOP_ROW = /^\s*([\d.]+)%\s+(.+?)\s*$/;
/** Symbol tag such as `[.]`, `[k]`, `[g]`, `[u]` followed by the symbol name. */
const SYMBOL_TAG = /\[[.kgu]\]\s*(.+)$/;

function isHeader(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed === "" ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("PerfTop") ||
    trimmed.startsWith("Samples") ||
    trimmed.startsWith("Events") ||
    trimmed.startsWith("Period")
  );
}

/** Parse `perf top --stdio` text into a CpuProfile */
export function parsePerfTop(
  output: string,
  options: { durationMs?: number } = {},
): CpuProfile {
  const hotSpots: Array<{ symbol: string; percentage: number }> = [];

  for (const rawLine of output.split(/\r?\n/)) {
    if (isHeader(rawLine)) {
      continue;
    }
    const row = TOP_ROW.exec(rawLine);
    if (row === null) {
      continue;
    }
    const percentage = Number.parseFloat(row[1] ?? "");
    let symbol = (row[2] ?? "").trim();
    const tag = SYMBOL_TAG.exec(symbol);
    if (tag !== null && tag[1] !== undefined) {
      symbol = tag[1].trim();
    }
    if (Number.isNaN(percentage) || symbol === "") {
      continue;
    }
    hotSpots.push({ symbol, percentage });
  }

  if (hotSpots.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse perf top output: no samples found",
      [
        "Verify perf top produced samples (check kernel.perf_event_paranoid and CAP_PERFMON).",
      ],
    );
  }

  hotSpots.sort((a, b) => b.percentage - a.percentage);

  // perf top does not emit absolute sample counts per row; use a stable
  // synthetic total so folded weights stay proportional to the percentages.
  const total = 1000;
  const foldedStacks = hotSpots.map((entry) => {
    const samples = Math.max(1, Math.round((entry.percentage / 100) * total));
    return `${entry.symbol} ${samples}`;
  });

  return {
    tool: "perf",
    durationMs: options.durationMs ?? 0,
    sampleCount: total,
    foldedStacks,
    hotSpots: hotSpots.slice(0, 50),
  };
}
