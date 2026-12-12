/**
 * `node --prof-process` text parser
 *
 * Reads the flat tick tables from the JavaScript and C++ sections and
 * converts them into a CpuProfile. V8 emits flat functions rather than
 * call trees here, so folded stacks carry one frame per function.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CpuProfile } from "../../types/index.js";

const SECTION_HEADER = /^\s*\[([^\]]+)\]:/;
const TICK_ROW = /^\s*(\d+)\s+([\d.]+)%\s+([\d.]+)%\s+(.+?)\s*$/;
const SECTIONS = new Set(["javascript", "c++"]);

/** Parse node --prof-process output into a CpuProfile */
export function parseNodeProfProcess(
  text: string,
  source = "node --prof-process output",
): CpuProfile {
  const ticks = new Map<string, number>();
  let section: string | undefined;
  let total = 0;

  for (const rawLine of text.split("\n")) {
    const header = SECTION_HEADER.exec(rawLine);
    if (header !== null) {
      section = (header[1] ?? "").trim().toLowerCase();
      continue;
    }
    if (section === undefined || !SECTIONS.has(section)) {
      continue;
    }
    const row = TICK_ROW.exec(rawLine);
    if (row === null) {
      continue;
    }
    const count = Number.parseInt(row[1] ?? "0", 10);
    const name = (row[4] ?? "").trim();
    if (!Number.isFinite(count) || count <= 0 || name === "" || name.toLowerCase() === "name") {
      continue;
    }
    ticks.set(name, (ticks.get(name) ?? 0) + count);
    total += count;
  }

  if (total === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No tick rows found in ${source}`,
      [
        "Run `node --prof app.js` followed by `node --prof-process isolate-*.log`.",
        "Use `--file` with the processed text, not the raw isolate log.",
      ],
    );
  }

  const hotSpots = [...ticks.entries()]
    .map(([symbol, count]) => ({
      symbol,
      percentage: (count / total) * 100,
    }))
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 50);

  return {
    tool: "node-cpuprof",
    durationMs: 0,
    sampleCount: total,
    foldedStacks: [...ticks.entries()].map(([symbol, count]) => `${symbol} ${count}`),
    hotSpots,
  };
}