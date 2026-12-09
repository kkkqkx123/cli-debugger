/**
 * SystemProbe — system and container resource snapshots
 *
 * snapshot reads per-process /proc counters into a ProcessBaseline.
 * system reads load average and memory into a SystemSnapshot.
 * io combines /proc/<pid>/io with optional strace aggregation.
 * cgroup and container surface container limits and OOM signals.
 */

import os from "node:os";
import type { PerfConfig } from "../../types/config.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { parseStraceSummary } from "../parsers/native/strace-summary.js";
import { readCgroupMetrics, runDockerStats as readDockerStats, runPidstat, snapshotProc, snapshotSystemMemory } from "../tools/system.js";
import { runStraceSummary } from "../tools/syscall.js";
import type {
  IoProfile,
  PerfTarget,
  ProcessBaseline,
  SystemSnapshot,
} from "../types/index.js";

/** Options for SystemProbe */
export interface SystemProbeOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Process baseline options */
export interface SystemSnapshotOptions {
  durationMs?: number;
  includeSyscalls?: boolean;
  top?: number;
}

/** System and container resource probing */
export class SystemProbe {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: SystemProbeOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  /** Single-process resource baseline (CPU/RSS/PSS/threads/IO) */
  async snapshot(target: PerfTarget): Promise<ProcessBaseline> {
    const proc = await snapshotProc(target.pid);
    return {
      pid: target.pid,
      runtime: target.runtime,
      cpuPercent: proc.cpuPercent,
      rssBytes: proc.rssBytes,
      ...(proc.pssBytes === undefined ? {} : { pssBytes: proc.pssBytes }),
      threadCount: proc.threadCount,
      ...(proc.ioReadBytes === undefined ? {} : { ioReadBytes: proc.ioReadBytes }),
      ...(proc.ioWriteBytes === undefined ? {} : { ioWriteBytes: proc.ioWriteBytes }),
      ...(proc.startTime === undefined ? {} : { startTime: proc.startTime }),
    };
  }

  /** System-wide CPU / load / memory / swap snapshot */
  async system(): Promise<SystemSnapshot> {
    const memory = await snapshotSystemMemory();
    const load = os.loadavg();
    const cpuCount = Math.max(1, os.cpus().length);
    const cpuPercent = Math.min(
      100,
      ((load[0] ?? 0) / cpuCount) * 100,
    );
    return {
      timestamp: new Date(),
      cpuPercent,
      loadAvg: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
      memUsedBytes: memory.memUsedBytes,
      memTotalBytes: memory.memTotalBytes,
      swapUsedBytes: memory.swapUsedBytes,
    };
  }

  /** Process IO profile with optional syscall breakdown */
  async io(target: PerfTarget, options: SystemSnapshotOptions = {}): Promise<IoProfile> {
    const durationMs = options.durationMs ?? 5000;
    const before = await snapshotProc(target.pid);
    let breakdown: IoProfile["syscallBreakdown"] = [];
    if (options.includeSyscalls !== false) {
      try {
        const raw = await runStraceSummary(target.pid, {
          ...(this.runner === undefined ? {} : { runner: this.runner }),
          durationMs,
          timeout: (this.config.timeout ?? 30000) + durationMs,
          ...(this.config.toolPaths === undefined
            ? {}
            : { toolPaths: this.config.toolPaths }),
        });
        const summary = parseStraceSummary(`${raw.stdout}\n${raw.stderr}`, {
          durationMs,
        });
        breakdown = summary.calls
          .slice(0, options.top ?? 20)
          .map((entry) => ({
            name: entry.syscall,
            count: entry.count,
            totalMs: entry.totalMs,
          }));
      } catch {
        breakdown = [];
      }
    } else {
      await new Promise((resolve) => setTimeout(resolve, durationMs));
    }
    const after = await snapshotProc(target.pid);
    const readBytes = Math.max(
      0,
      (after.ioReadBytes ?? 0) - (before.ioReadBytes ?? 0),
    );
    const writeBytes = Math.max(
      0,
      (after.ioWriteBytes ?? 0) - (before.ioWriteBytes ?? 0),
    );
    return { durationMs, readBytes, writeBytes, syscallBreakdown: breakdown };
  }

  /** cgroup v2 indicators for a containerized target */
  async cgroup(target: PerfTarget): Promise<SystemSnapshot["cgroup"]> {
    const metrics = await readCgroupMetrics(target.pid);
    if (metrics === undefined) {
      return undefined;
    }
    return {
      ...(metrics.cpuQuota === undefined ? {} : { cpuQuota: metrics.cpuQuota }),
      ...(metrics.memoryCurrentBytes === undefined
        ? {}
        : { memoryCurrentBytes: metrics.memoryCurrentBytes }),
      ...(metrics.oomEvents === undefined ? {} : { oomEvents: metrics.oomEvents }),
    };
  }

  /** Container-level CPU / memory via docker stats (best effort) */
  async container(target: PerfTarget): Promise<{
    id?: string;
    cpuPercent?: number;
    memBytes?: number;
  }> {
    const metrics = await readCgroupMetrics(target.pid);
    if (metrics?.id === undefined) {
      return {};
    }
    const stats = await readDockerStats(metrics.id);
    if (stats.trim() === "") {
      return { id: metrics.id };
    }
    const cpuMatch = /([\d.]+)%/.exec(stats);
    const memMatch = /([\d.]+)\s*([KMG]?i?B)/i.exec(stats);
    return {
      id: metrics.id,
      ...(cpuMatch?.[1] === undefined
        ? {}
        : { cpuPercent: Number.parseFloat(cpuMatch[1]) }),
      ...(memMatch?.[1] === undefined
        ? {}
        : { memBytes: parseFloat(memMatch[1]) * 1024 * 1024 }),
    };
  }
}

// Re-export helpers used by tests without importing tools directly
export { runPidstat };
