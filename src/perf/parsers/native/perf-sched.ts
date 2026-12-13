/**
 * perf sched report --stdio parser
 *
 * `perf sched report` prints per-task statistics after the scheduler
 * latency table: runtime, number of switches, migrations and delay
 * distribution (min / avg / max). Aggregates the rows into a
 * SchedulerAnalysis result.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { SchedulerAnalysis } from "../../types/index.js";

interface SchedulerRow {
  task: string;
  runtimeMs: number;
  switches: number;
  migrations: number;
  avgDelayMs: number;
  maxDelayMs: number;
}

// Rows carry five numeric columns (runtime, switches, migrations, avg
// delay, max delay) after the task name. perf renders them with pipe
// separators on some versions; both layouts are stripped to whitespace.
function isNumericToken(token: string): boolean {
  return /^[\d.]+$/.test(token);
}

function parseRow(line: string): SchedulerRow | undefined {
  const tokens = line.replace(/\|/g, " ").trim().split(/\s+/);
  if (tokens.length < 6) {
    return undefined;
  }
  const numerics = tokens.slice(-5);
  if (!numerics.every((token) => isNumericToken(token))) {
    return undefined;
  }
  const task = tokens.slice(0, tokens.length - 5).join(" ");
  if (task === "" || task.startsWith(".")) {
    return undefined;
  }
  return {
    task,
    runtimeMs: Number.parseFloat(numerics[0] ?? "0"),
    switches: Number.parseInt(numerics[1] ?? "0", 10),
    migrations: Number.parseInt(numerics[2] ?? "0", 10),
    avgDelayMs: Number.parseFloat(numerics[3] ?? "0"),
    maxDelayMs: Number.parseFloat(numerics[4] ?? "0"),
  };
}

/** Parse `perf sched report --stdio` output into a SchedulerAnalysis */
export function parsePerfSchedReport(
  content: string,
  options: { durationMs?: number; file?: string } = {},
): SchedulerAnalysis {
  const source = options.file ?? "perf sched report";
  const trimmed = content.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} output is empty`,
      ["Capture a recording with `perf sched record` before reporting."],
    );
  }
  const rows: SchedulerRow[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const row = parseRow(line.trim());
    if (row !== undefined) {
      rows.push(row);
    }
  }
  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No scheduler rows found in ${source}`,
      [
        "The recording may not contain sched_switch events.",
        "Re-capture with `perf sched record` (root or CAP_PERFMON required).",
      ],
    );
  }
  rows.sort((a, b) => b.avgDelayMs - a.avgDelayMs);
  return {
    tool: "perf",
    durationMs: options.durationMs ?? 0,
    tasks: rows.slice(0, 50),
  };
}
