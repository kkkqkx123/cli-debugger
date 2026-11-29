/**
 * Linux procfs probes
 *
 * Kept small and dependency-free so TargetResolver can enrich targets
 * without pulling in platform-specific shell commands on Linux.
 */

import fs from "node:fs/promises";
import process from "node:process";

/** Parsed subset of /proc/<pid>/status */
export interface ProcStatus {
  uid?: number;
  name?: string;
}

/** Parsed subset of /proc/<pid>/stat */
export interface ProcStat {
  startTime?: number;
}

/** Procfs access used by TargetResolver (injectable for tests) */
export interface ProcReader {
  cmdline(pid: number): Promise<string[] | null>;
  status(pid: number): Promise<ProcStatus | null>;
  stat(pid: number): Promise<ProcStat | null>;
  exe(pid: number): Promise<string | null>;
  environ(pid: number): Promise<Record<string, string> | null>;
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

const procRoot = "/proc";

function procPath(pid: number, name: string): string {
  return `${procRoot}/${pid}/${name}`;
}

/** Procfs is only available on Linux */
export function supportsProcfs(): boolean {
  return process.platform === "linux";
}

/** Default Linux procfs reader */
export const linuxProcReader: ProcReader = {
  async cmdline(pid: number): Promise<string[] | null> {
    if (!supportsProcfs()) {
      return null;
    }
    const content = await readText(procPath(pid, "cmdline"));
    if (content === null) {
      return null;
    }
    return content.split("\0").filter((part) => part.length > 0);
  },

  async status(pid: number): Promise<ProcStatus | null> {
    if (!supportsProcfs()) {
      return null;
    }
    const content = await readText(procPath(pid, "status"));
    if (content === null) {
      return null;
    }
    const uidMatch = /^Uid:\s+(\d+)/m.exec(content);
    const nameMatch = /^Name:\s+(.+)$/m.exec(content);
    const result: ProcStatus = {};
    if (uidMatch?.[1] !== undefined) {
      result.uid = Number.parseInt(uidMatch[1], 10);
    }
    if (nameMatch?.[1] !== undefined) {
      result.name = nameMatch[1].trim();
    }
    return result;
  },

  async stat(pid: number): Promise<ProcStat | null> {
    if (!supportsProcfs()) {
      return null;
    }
    const content = await readText(procPath(pid, "stat"));
    if (content === null) {
      return null;
    }
    // Field 2 (comm) is wrapped in parentheses and may contain spaces.
    const end = content.lastIndexOf(")");
    if (end === -1) {
      return null;
    }
    const fields = content.slice(end + 2).split(/\s+/);
    // Field 22 is starttime; fields[0] is field 3 (state).
    const rawStartTime = fields[19];
    if (rawStartTime === undefined) {
      return null;
    }
    const startTime = Number.parseInt(rawStartTime, 10);
    return Number.isNaN(startTime) ? null : { startTime };
  },

  async exe(pid: number): Promise<string | null> {
    if (!supportsProcfs()) {
      return null;
    }
    try {
      return await fs.readlink(procPath(pid, "exe"));
    } catch {
      return null;
    }
  },

  async environ(pid: number): Promise<Record<string, string> | null> {
    if (!supportsProcfs()) {
      return null;
    }
    const content = await readText(procPath(pid, "environ"));
    if (content === null) {
      return null;
    }
    const result: Record<string, string> = {};
    for (const entry of content.split("\0")) {
      const separator = entry.indexOf("=");
      if (separator > 0) {
        result[entry.slice(0, separator)] = entry.slice(separator + 1);
      }
    }
    return result;
  },
};

/** Read /proc/sys/kernel/perf_event_paranoid */
export async function readPerfEventParanoid(): Promise<number | undefined> {
  if (!supportsProcfs()) {
    return undefined;
  }
  const content = await readText(`${procRoot}/sys/kernel/perf_event_paranoid`);
  if (content === null) {
    return undefined;
  }
  const value = Number.parseInt(content.trim(), 10);
  return Number.isNaN(value) ? undefined : value;
}

/** Read /proc/sys/kernel/yama/ptrace_scope */
export async function readPtraceScope(): Promise<number | undefined> {
  if (!supportsProcfs()) {
    return undefined;
  }
  const content = await readText(`${procRoot}/sys/kernel/yama/ptrace_scope`);
  if (content === null) {
    return undefined;
  }
  const value = Number.parseInt(content.trim(), 10);
  return Number.isNaN(value) ? undefined : value;
}