/**
 * perf off-CPU / sched / lock output parser
 *
 * Handles `perf script` off-CPU folded lines and `perf lock report`
 * contention tables, converging on OffCpuProfile and LockProfile inputs.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { LockProfile, OffCpuProfile } from "../../types/index.js";

const FOLDED = /^(\S(?:.*\S)?)\s+(\d+)\s*$/;
const LOCK_ROW =
  /^\s*(.+?)\s+(\d+)\s+([\d.]+)\s*ms\s*$/;

function topSymbol(stack: string): { symbol: string; waitReason?: string } {
  const frames = stack.split(";");
  const leaf = frames[frames.length - 1] ?? stack;
  const trimmed = leaf.trim();
  if (/^(schedule|__schedule|do_nanosleep|poll|epoll_wait|futex|read|recv)/i.test(trimmed)) {
    return { symbol: trimmed, waitReason: trimmed };
  }
  return { symbol: trimmed === "" ? stack : trimmed };
}

/** Parse off-CPU folded text into an OffCpuProfile */
export function parsePerfOffCpu(
  output: string,
  options: { durationMs?: number; tool?: OffCpuProfile["tool"] } = {},
): OffCpuProfile {
  const foldedStacks: string[] = [];
  const counts = new Map<string, { ms: number; waitReason?: string }>();
  let total = 0;

  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const match = FOLDED.exec(trimmed);
    if (match === null || !(match[1]?.includes(";"))) {
      continue;
    }
    const ms = Number.parseInt(match[2] ?? "0", 10);
    if (Number.isNaN(ms) || ms <= 0) {
      continue;
    }
    foldedStacks.push(trimmed);
    total += ms;
    const { symbol, waitReason } = topSymbol(match[1] ?? "");
    const entry = counts.get(symbol) ?? { ms: 0, waitReason };
    entry.ms += ms;
    if (entry.waitReason === undefined) {
      entry.waitReason = waitReason;
    }
    counts.set(symbol, entry);
  }

  if (foldedStacks.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse off-CPU output: no folded stacks found",
      ["Collect off-CPU stacks with perf record -e sched:sched_switch."],
    );
  }

  const hotSpots = [...counts.entries()]
    .map(([symbol, value]) => ({
      symbol,
      offCpuMs: value.ms,
      percentage: total === 0 ? 0 : (value.ms / total) * 100,
      ...(value.waitReason === undefined ? {} : { waitReason: value.waitReason }),
    }))
    .sort((a, b) => b.offCpuMs - a.offCpuMs)
    .slice(0, 30);

  return {
    tool: options.tool ?? "perf",
    durationMs: options.durationMs ?? 0,
    totalOffCpuMs: total,
    hotSpots,
    foldedStacks,
  };
}

/** Parse `perf lock report` contention text into lock contentions */
export function parsePerfLock(
  output: string,
  options: { durationMs?: number } = {},
): LockProfile {
  const contentions: LockProfile["contentions"] = [];

  for (const line of output.split("\n")) {
    const match = LOCK_ROW.exec(line);
    if (match === null) {
      continue;
    }
    const lock = (match[1] ?? "").trim();
    const waiters = Number.parseInt(match[2] ?? "0", 10);
    const totalWaitMs = Number.parseFloat(match[3] ?? "0");
    if (lock === "" || Number.isNaN(waiters) || Number.isNaN(totalWaitMs)) {
      continue;
    }
    contentions.push({ lock, waiters, totalWaitMs });
  }

  if (contentions.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse perf lock output: no contentions found",
      ["Run perf lock record followed by perf lock report."],
    );
  }

  contentions.sort((a, b) => b.totalWaitMs - a.totalWaitMs);
  return {
    tool: "perf-lock",
    durationMs: options.durationMs ?? 0,
    contentions: contentions.slice(0, 30),
    deadlocks: [],
  };
}
