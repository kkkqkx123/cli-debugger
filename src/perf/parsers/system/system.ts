/**
 * System resource parsers
 *
 * Covers pidstat tabular output, /proc/<pid>/io key-value files,
 * /proc/<pid>/smaps_rollup PSS/RSS lines, /proc/meminfo and cgroup v2
 * cpu.stat / memory.current / memory.events files.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";

const KV_LINE = /^([A-Za-z_]+):\s*(\d+)/;
const PSS_LINE = /^(Pss|Rss|Swap):\s+(\d+)\s+kB/;
const PURE_NUMBER = /^[\d.]+$/;

function bytes(n: number): number {
  return n;
}

/**
 * Parse `pidstat -p <pid>` style rows (best effort, column-tolerant).
 *
 * pidstat column layouts vary by sysstat version, so rows are detected
 * heuristically: any data line with at least four plain numbers
 * contributes its fourth number as %CPU.
 */
export function parsePidstat(output: string): Array<{
  cpuPercent: number;
  rssKb: number;
  threads: number;
}> {
  const rows: Array<{ cpuPercent: number; rssKb: number; threads: number }> = [];
  let cpuColumn = -1;
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") {
      continue;
    }
    const tokens = trimmed.split(/\s+/);
    const headerIndex = tokens.indexOf("%CPU");
    if (headerIndex !== -1) {
      cpuColumn = headerIndex;
      continue;
    }
    if (/^linux\b/i.test(trimmed) || tokens.includes("PID")) {
      continue;
    }
    if (cpuColumn !== -1 && cpuColumn < tokens.length) {
      const cpu = Number.parseFloat(tokens[cpuColumn] ?? "");
      if (!Number.isNaN(cpu)) {
        rows.push({ cpuPercent: cpu, rssKb: 0, threads: 0 });
        continue;
      }
    }
    const numbers = tokens
      .filter((token) => PURE_NUMBER.test(token))
      .map((token) => Number.parseFloat(token))
      .filter((value) => !Number.isNaN(value));
    if (numbers.length < 2) {
      continue;
    }
    const cpu = numbers[numbers.length - 2];
    if (cpu === undefined) {
      continue;
    }
    rows.push({ cpuPercent: cpu, rssKb: 0, threads: 0 });
  }
  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse pidstat output: no rows found",
      ["Run pidstat -p <pid> <interval> <count> on Linux."],
    );
  }
  return rows;
}

/** Parse /proc/<pid>/io content into read/write byte counters */
export function parseProcIo(content: string): { readBytes: number; writeBytes: number } {
  let readBytes = 0;
  let writeBytes = 0;
  for (const line of content.split("\n")) {
    const match = KV_LINE.exec(line.trim());
    if (match === null) {
      continue;
    }
    const key = match[1] ?? "";
    const value = Number.parseInt(match[2] ?? "0", 10);
    if (Number.isNaN(value)) {
      continue;
    }
    if (key === "read_bytes") {
      readBytes = bytes(value);
    } else if (key === "write_bytes") {
      writeBytes = bytes(value);
    }
  }
  if (readBytes === 0 && writeBytes === 0 && !/read_bytes/.test(content)) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse /proc/<pid>/io: no byte counters found",
      ["Verify the process exists and /proc is mounted."],
    );
  }
  return { readBytes, writeBytes };
}

/** Parse /proc/<pid>/smaps_rollup PSS / RSS / Swap lines */
export function parseSmapsRollup(content: string): {
  pssBytes: number;
  rssBytes: number;
  swapBytes: number;
} {
  let pssBytes = 0;
  let rssBytes = 0;
  let swapBytes = 0;
  for (const line of content.split("\n")) {
    const match = PSS_LINE.exec(line.trim());
    if (match === null) {
      continue;
    }
    const kb = Number.parseInt(match[2] ?? "0", 10);
    if (Number.isNaN(kb)) {
      continue;
    }
    if (match[1] === "Pss") {
      pssBytes = kb * 1024;
    } else if (match[1] === "Rss") {
      rssBytes = kb * 1024;
    } else {
      swapBytes = kb * 1024;
    }
  }
  if (pssBytes === 0 && rssBytes === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse smaps_rollup: no PSS/RSS lines found",
      ["Verify the kernel exposes /proc/<pid>/smaps_rollup."],
    );
  }
  return { pssBytes, rssBytes, swapBytes };
}

/** Parse /proc/meminfo MemTotal / MemAvailable / SwapTotal / SwapFree */
export function parseMemInfo(content: string): {
  totalBytes: number;
  availableBytes: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
} {
  let totalKb = 0;
  let availableKb = 0;
  let swapTotalKb = 0;
  let swapFreeKb = 0;
  for (const line of content.split("\n")) {
    const match = /^([A-Za-z()]+):\s+(\d+)\s+kB/.exec(line.trim());
    if (match === null) {
      continue;
    }
    const kb = Number.parseInt(match[2] ?? "0", 10);
    if (Number.isNaN(kb)) {
      continue;
    }
    switch (match[1]) {
      case "MemTotal":
        totalKb = kb;
        break;
      case "MemAvailable":
        availableKb = kb;
        break;
      case "SwapTotal":
        swapTotalKb = kb;
        break;
      case "SwapFree":
        swapFreeKb = kb;
        break;
      default:
        break;
    }
  }
  if (totalKb === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse meminfo: no MemTotal found",
      ["Verify /proc/meminfo is readable."],
    );
  }
  return {
    totalBytes: totalKb * 1024,
    availableBytes: availableKb * 1024,
    swapTotalBytes: swapTotalKb * 1024,
    swapFreeBytes: swapFreeKb * 1024,
  };
}

/** Parse cgroup v2 memory.events oom_kill counters */
export function parseMemoryEvents(content: string): { oomEvents: number } {
  let oomEvents = 0;
  for (const line of content.split("\n")) {
    const match = /^(oom_kill|max)\s+(\d+)/.exec(line.trim());
    if (match !== null && match[1] === "oom_kill") {
      const value = Number.parseInt(match[2] ?? "0", 10);
      oomEvents = Number.isNaN(value) ? 0 : value;
    }
  }
  return { oomEvents };
}
