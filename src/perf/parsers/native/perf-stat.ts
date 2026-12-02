/**
 * perf stat output parser
 *
 * Parses lines such as:
 * `     1,234,567      cycles                    #    0.123 GHz`
 * `       12.34 msec task-clock                #    0.012 CPUs utilized`
 * into structured event counters.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { PerfEventCounters } from "../../types/index.js";

const TASK_CLOCK = /task-clock/i;
const CONTEXT_SWITCHES = /context-switches/i;
const CPU_MIGRATIONS = /cpu-migrations/i;
const PAGE_FAULTS = /page-faults/i;
const UNIT = /^(msec|sec|usec|nsec)$/i;

function parseNumber(raw: string): number | undefined {
  const value = Number.parseFloat(raw.replace(/,/g, ""));
  return Number.isNaN(value) ? undefined : value;
}

/** Parse `perf stat` stderr/stdout text into event counters */
export function parsePerfStat(
  output: string,
  options: { durationMs?: number } = {},
): PerfEventCounters {
  const events: PerfEventCounters["events"] = [];
  let taskClockMs: number | undefined;
  let contextSwitches: number | undefined;
  let cpuMigrations: number | undefined;
  let pageFaults: number | undefined;

  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("Performance counter")) {
      continue;
    }
    const hash = line.indexOf("#");
    const head = (hash === -1 ? line : line.slice(0, hash)).trim();
    const tokens = head.split(/\s+/);
    // Real perf stat rows are `value [unit] event`, e.g. `12.34 msec task-clock`.
    if (tokens.length < 2) {
      continue;
    }
    const value = parseNumber(tokens[0] ?? "");
    const name =
      tokens.length >= 3 && UNIT.test(tokens[1] ?? "")
        ? (tokens[2] ?? "")
        : (tokens[1] ?? "");
    if (value === undefined || name.trim() === "") {
      continue;
    }
    if (TASK_CLOCK.test(name)) {
      taskClockMs = /msec/i.test(line) ? value : value * 1000;
      events.push({ name, value, unit: "msec" });
      continue;
    }
    if (CONTEXT_SWITCHES.test(name)) {
      contextSwitches = value;
    } else if (CPU_MIGRATIONS.test(name)) {
      cpuMigrations = value;
    } else if (PAGE_FAULTS.test(name)) {
      pageFaults = value;
    }
    events.push({ name, value });
  }

  if (events.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse perf stat output: no counters found",
      ["Verify perf ran with sufficient permissions."],
    );
  }

  return {
    durationMs: options.durationMs ?? 0,
    events,
    ...(taskClockMs === undefined ? {} : { taskClockMs }),
    ...(contextSwitches === undefined ? {} : { contextSwitches }),
    ...(cpuMigrations === undefined ? {} : { cpuMigrations }),
    ...(pageFaults === undefined ? {} : { pageFaults }),
  };
}
