/**
 * System resource helpers (pidstat / /proc / cgroup / containers)
 *
 * All readers are file-based and dependency-free. Missing files (macOS,
 * Windows, restricted containers) return undefined so callers can record
 * a degradation instead of failing the whole checkup.
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import { findExecutable } from "../capability.js";
import {
  parseMemoryEvents,
  parseMemInfo,
  parseProcIo,
  parseSmapsRollup,
} from "../parsers/system/system.js";

/** Lightweight process resource snapshot */
export interface ProcSnapshot {
  cpuPercent: number;
  rssBytes: number;
  pssBytes?: number;
  threadCount: number;
  ioReadBytes?: number;
  ioWriteBytes?: number;
  startTime?: number;
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Read /proc/<pid>/io byte counters */
export async function readProcIo(
  pid: number,
): Promise<{ readBytes: number; writeBytes: number } | undefined> {
  const content = await readText(`/proc/${pid}/io`);
  if (content === undefined) {
    return undefined;
  }
  try {
    return parseProcIo(content);
  } catch {
    return undefined;
  }
}

/** Read /proc/<pid>/smaps_rollup PSS / RSS / Swap */
export async function readSmapsRollup(
  pid: number,
): Promise<{ pssBytes: number; rssBytes: number; swapBytes: number } | undefined> {
  const content = await readText(`/proc/${pid}/smaps_rollup`);
  if (content === undefined) {
    return undefined;
  }
  try {
    return parseSmapsRollup(content);
  } catch {
    return undefined;
  }
}

/** Read /proc/<pid>/stat starttime (field 22) for PID reuse checks */
export async function readProcStartTime(pid: number): Promise<number | undefined> {
  const content = await readText(`/proc/${pid}/stat`);
  if (content === undefined) {
    return undefined;
  }
  const end = content.lastIndexOf(")");
  if (end === -1) {
    return undefined;
  }
  const fields = content.slice(end + 2).split(/\s+/);
  const raw = fields[19];
  if (raw === undefined) {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isNaN(value) ? undefined : value;
}

/** Count threads via /proc/<pid>/task */
export async function countThreads(pid: number): Promise<number> {
  try {
    const entries = await fs.readdir(`/proc/${pid}/task`);
    return entries.length;
  } catch {
    return 0;
  }
}

/** Resident memory via /proc/<pid>/statm (second field, pages) */
export async function readRssBytes(pid: number): Promise<number> {
  const content = await readText(`/proc/${pid}/statm`);
  if (content === undefined) {
    return 0;
  }
  const fields = content.trim().split(/\s+/);
  const pages = Number.parseInt(fields[1] ?? "0", 10);
  if (Number.isNaN(pages)) {
    return 0;
  }
  return pages * 4096;
}

/** jiffies per second for /proc/<pid>/stat CPU accounting (Linux default) */
const PROC_CLK_TCK = 100;

interface ProcCpuBaseline {
  utime: number;
  stime: number;
  wallMs: number;
  startTime: number | undefined;
}

const procCpuBaselines = new Map<number, ProcCpuBaseline>();

/** Clear cached CPU baselines (tests only) */
export function clearProcCpuBaseline(pid?: number): void {
  if (pid === undefined) {
    procCpuBaselines.clear();
    return;
  }
  procCpuBaselines.delete(pid);
}

/** Parse utime/stime/starttime from /proc/<pid>/stat content */
function parseProcCpuTimes(content: string): { utime: number; stime: number; startTime: number | undefined } | undefined {
  const end = content.lastIndexOf(")");
  if (end === -1) {
    return undefined;
  }
  const fields = content.slice(end + 2).split(/\s+/);
  const utime = Number.parseInt(fields[11] ?? "", 10);
  const stime = Number.parseInt(fields[12] ?? "", 10);
  const rawStart = fields[19] ?? "";
  if (Number.isNaN(utime) || Number.isNaN(stime)) {
    return undefined;
  }
  const parsedStart = Number.parseInt(rawStart, 10);
  return {
    utime,
    stime,
    startTime: Number.isNaN(parsedStart) ? undefined : parsedStart,
  };
}

/** Delta-based process CPU percent; first sample per PID returns 0 */
export async function readCpuPercent(pid: number, startTime: number | undefined): Promise<number> {
  const content = await readText(`/proc/${pid}/stat`);
  if (content === undefined) {
    return 0;
  }
  const times = parseProcCpuTimes(content);
  if (times === undefined) {
    return 0;
  }
  const now = Date.now();
  const previous = procCpuBaselines.get(pid);
  procCpuBaselines.set(pid, {
    utime: times.utime,
    stime: times.stime,
    wallMs: now,
    startTime: times.startTime ?? startTime,
  });
  if (previous === undefined) {
    return 0;
  }
  const currentStart = times.startTime ?? startTime;
  if (previous.startTime !== undefined && currentStart !== undefined && previous.startTime !== currentStart) {
    return 0;
  }
  const deltaJiffies = times.utime + times.stime - previous.utime - previous.stime;
  const deltaSec = (now - previous.wallMs) / 1000;
  if (!(deltaSec > 0) || deltaJiffies <= 0) {
    return 0;
  }
  const cpuCount = Math.max(1, os.cpus().length);
  const percent = (deltaJiffies / PROC_CLK_TCK / deltaSec) * 100;
  if (!Number.isFinite(percent) || percent < 0) {
    return 0;
  }
  return Math.min(percent, 100 * cpuCount);
}

/** Best-effort per-process snapshot from /proc */
export async function snapshotProc(pid: number): Promise<ProcSnapshot> {
  const [rssBytes, smaps, io, startTime, threadCount, cpuPercent] = await Promise.all([
    readRssBytes(pid),
    readSmapsRollup(pid),
    readProcIo(pid),
    readProcStartTime(pid),
    countThreads(pid),
    readCpuPercent(pid, undefined),
  ]);
  return {
    cpuPercent,
    rssBytes,
    ...(smaps?.pssBytes === undefined ? {} : { pssBytes: smaps.pssBytes }),
    threadCount,
    ...(io?.readBytes === undefined ? {} : { ioReadBytes: io.readBytes }),
    ...(io?.writeBytes === undefined ? {} : { ioWriteBytes: io.writeBytes }),
    ...(startTime === undefined ? {} : { startTime }),
  };
}

/** System-wide memory snapshot from /proc/meminfo or os module */
export async function snapshotSystemMemory(): Promise<{
  memTotalBytes: number;
  memUsedBytes: number;
  swapUsedBytes: number;
}> {
  const content = await readText("/proc/meminfo");
  if (content !== undefined) {
    try {
      const parsed = parseMemInfo(content);
      return {
        memTotalBytes: parsed.totalBytes,
        memUsedBytes: parsed.totalBytes - parsed.availableBytes,
        swapUsedBytes: parsed.swapTotalBytes - parsed.swapFreeBytes,
      };
    } catch {
      // Fall through to os module
    }
  }
  const total = os.totalmem();
  const free = os.freemem();
  return { memTotalBytes: total, memUsedBytes: total - free, swapUsedBytes: 0 };
}

/** cgroup v2 metrics for a PID (undefined outside Linux cgroup v2) */
export async function readCgroupMetrics(
  pid: number,
): Promise<
  | { cpuQuota?: number; memoryCurrentBytes?: number; oomEvents?: number; id?: string }
  | undefined
> {
  const cgroupFile = await readText(`/proc/${pid}/cgroup`);
  if (cgroupFile === undefined) {
    return undefined;
  }
  const match = /^0::(.+)$/m.exec(cgroupFile);
  const group = (match?.[1] ?? "").trim();
  if (group === "" || group === "/") {
    return undefined;
  }
  const base = `/sys/fs/cgroup${group}`;
  const [current, events, containerId] = await Promise.all([
    readText(`${base}/memory.current`),
    readText(`${base}/memory.events`),
    readContainerId(pid),
  ]);
  const memoryCurrentBytes =
    current === undefined ? undefined : Number.parseInt(current.trim(), 10);
  const oomEvents =
    events === undefined ? undefined : parseMemoryEvents(events).oomEvents;
  return {
    ...(Number.isNaN(memoryCurrentBytes) || memoryCurrentBytes === undefined
      ? {}
      : { memoryCurrentBytes }),
    ...(oomEvents === undefined ? {} : { oomEvents }),
    ...(containerId === undefined ? {} : { id: containerId }),
  };
}

/** Container id from /proc/<pid>/cgroup or /.dockerenv */
async function readContainerId(pid: number): Promise<string | undefined> {
  const cgroup = await readText(`/proc/${pid}/cgroup`);
  if (cgroup !== undefined) {
    const match = /(?:docker|kubepods|containerd)[/-]([0-9a-f]{12,64})/i.exec(cgroup);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  try {
    await fs.access("/.dockerenv");
    return "docker";
  } catch {
    return undefined;
  }
}

/** Run pidstat for one window (Linux only, best effort) */
export function runPidstat(
  pid: number,
  options: { intervalSecs?: number; count?: number } = {},
): Promise<string> {
  const executable = findExecutable("pidstat") ?? "pidstat";
  const interval = options.intervalSecs ?? 1;
  const count = options.count ?? 1;
  return new Promise<string>((resolve) => {
    execFile(
      executable,
      ["-p", String(pid), String(interval), String(count)],
      { timeout: 15000 },
      (error, stdout) => {
        if (error) {
          resolve("");
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/** docker stats for one container (best effort, empty when unavailable) */
export function runDockerStats(containerId: string): Promise<string> {
  const executable = findExecutable("docker") ?? "docker";
  return new Promise<string>((resolve) => {
    execFile(
      executable,
      ["stats", containerId, "--no-stream", "--format", "{{.CPUPerc}} {{.MemUsage}}"],
      { timeout: 15000 },
      (error, stdout) => {
        if (error) {
          resolve("");
          return;
        }
        resolve(stdout);
      },
    );
  });
}
