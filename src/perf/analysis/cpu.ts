/**
 * CpuProfiler — perf sampling for native and cross-language targets
 *
 * stat wraps `perf stat`, profile wraps `perf record` + `perf report`,
 * top returns a cancellable `perf top` handle. All paths degrade with
 * guided errors when perf is unavailable or unprivileged.
 */

import type { PerfConfig } from "../../types/config.js";
import { parsePerfReport } from "../parsers/native/perf-report.js";
import { parsePerfStat } from "../parsers/native/perf-stat.js";
import {
  checkPerfAvailable,
  runPerfRecord,
  runPerfReport,
} from "../tools/perf.js";
import { runPerfStat } from "../tools/perf.js";
import type { AsyncCommandHandle } from "../runners/runner.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { findExecutable } from "../capability.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { CpuProfile, PerfEventCounters, PerfTarget } from "../types/index.js";

/** Options for CpuProfiler */
export interface CpuProfilerOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for stat collection */
export interface CpuStatOptions {
  durationMs?: number;
  timeout?: number;
}

/** Options for profile collection */
export interface CpuProfileOptions {
  durationMs?: number;
  frequency?: number;
  callGraph?: boolean;
  outputDir?: string;
  timeout?: number;
}

/** Options for top sampling */
export interface CpuTopOptions {
  intervalMs?: number;
  timeout?: number;
}

/** perf-backed CPU sampling */
export class CpuProfiler {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: CpuProfilerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  private timeoutFor(explicit?: number): number {
    return explicit ?? this.config.timeout ?? 30000;
  }

  private toolPaths(): Record<string, string> | undefined {
    return this.config.toolPaths;
  }

  /** Check perf availability with kernel guidance */
  async check(): Promise<{ available: boolean; reason?: string; suggestions: string[] }> {
    return checkPerfAvailable(
      this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() },
    );
  }

  /** Event counters for one measurement window */
  async stat(target: PerfTarget, options: CpuStatOptions = {}): Promise<PerfEventCounters> {
    const result = await runPerfStat(target.pid, {
      durationMs: options.durationMs ?? 5000,
      timeout: this.timeoutFor(options.timeout),
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    return parsePerfStat(`${result.stdout}\n${result.stderr}`, {
      durationMs: options.durationMs ?? 5000,
    });
  }

  /** Call-stack sampling profile with hot spots and folded stacks */
  async profile(target: PerfTarget, options: CpuProfileOptions = {}): Promise<CpuProfile> {
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runPerfRecord(target.pid, {
      durationMs,
      frequency: options.frequency ?? 99,
      callGraph: options.callGraph ?? true,
      outputDir: options.outputDir ?? this.config.outputDir ?? ".",
      timeout: this.timeoutFor(options.timeout) + durationMs,
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    try {
      const report = await runPerfReport(dataFile, {
        timeout: this.timeoutFor(options.timeout),
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
      });
      const profile = parsePerfReport(`${report.stdout}\n${report.stderr}`, {
        durationMs,
      });
      if (this.config.keepArtifacts !== true) {
        const { default: fs } = await import("node:fs/promises");
        await fs.unlink(dataFile).catch(() => undefined);
      }
      return profile;
    } catch (error) {
      if (this.config.keepArtifacts !== true) {
        const { default: fs } = await import("node:fs/promises");
        await fs.unlink(dataFile).catch(() => undefined);
      }
      throw error;
    }
  }

  /** Join folded stacks into flame-graph input text */
  foldedStacks(profile: CpuProfile): string {
    return profile.foldedStacks.join("\n");
  }

  /** Live `perf top` sampling; returns a cancellable handle */
  async top(target: PerfTarget, _options: CpuTopOptions = {}): Promise<AsyncCommandHandle> {
    const executable =
      findExecutable("perf", {
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
      }) ?? "perf";
    if (process.platform !== "linux") {
      throw new PerfError(
        PerfErrorCode.UnsupportedPlatform,
        `perf top is only supported on Linux (current: ${process.platform})`,
        ["Run the analysis on a Linux host."],
      );
    }
    const runner = this.runner ?? new LocalCommandRunner();
    return runner.runAsync(executable, ["top", "-p", String(target.pid)], {
      timeout: this.config.timeout ?? 30000,
    });
  }
}
