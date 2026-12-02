/**
 * strace -c summary parser
 *
 * Parses tables such as:
 * `% time     seconds  usecs/call     calls    errors syscall`
 * `------ ----------- ----------- --------- --------- ----------------`
 * ` 50.00    0.000123           2       100           read`
 * into a SyscallSummary.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { SyscallSummary } from "../../types/index.js";

const ROW =
  /^\s*([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([a-zA-Z0-9_]+)\s*$/;
const TOTAL_LINE = /^\s*100\.00\s+([\d.]+)\s+.*?\s+(\d+)\s+(\d+)?\s+total/i;

function secondsToMs(raw: string): number {
  const value = Number.parseFloat(raw);
  return Number.isNaN(value) ? 0 : value * 1000;
}

/** Parse `strace -c` stderr text into a SyscallSummary */
export function parseStraceSummary(
  output: string,
  options: { durationMs?: number; tool?: SyscallSummary["tool"] } = {},
): SyscallSummary {
  const calls: SyscallSummary["calls"] = [];
  let totalCalls = 0;

  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (
      trimmed === "" ||
      trimmed.startsWith("%") ||
      trimmed.startsWith("---")
    ) {
      continue;
    }
    const total = TOTAL_LINE.exec(line);
    if (total !== null) {
      const count = Number.parseInt(total[2] ?? "0", 10);
      totalCalls = Number.isNaN(count) ? totalCalls : count;
      continue;
    }
    const match = ROW.exec(line);
    if (match === null) {
      continue;
    }
    const totalMs = secondsToMs(match[2] ?? "0");
    const count = Number.parseInt(match[4] ?? "0", 10);
    const errors = Number.parseInt(match[5] ?? "0", 10);
    const syscall = (match[6] ?? "").trim();
    if (syscall === "" || syscall === "total" || Number.isNaN(count)) {
      continue;
    }
    calls.push({
      syscall,
      count,
      errors: Number.isNaN(errors) ? 0 : errors,
      totalMs,
    });
  }

  if (calls.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse strace summary: no syscall rows found",
      ["Run strace -c -p <pid> or strace -c -- <command>."],
    );
  }

  calls.sort((a, b) => b.totalMs - a.totalMs);
  if (totalCalls === 0) {
    totalCalls = calls.reduce((sum, entry) => sum + entry.count, 0);
  }

  return {
    tool: options.tool ?? "strace",
    durationMs: options.durationMs ?? 0,
    calls: calls.slice(0, 50),
    totalCalls,
  };
}
