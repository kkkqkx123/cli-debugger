/**
 * PhpProfiler — phpspy, Xdebug, php-spx and XHProf
 *
 * phpspy attaches over ptrace and prints folded stacks, so PHP-FPM
 * masters are expanded to workers first. Xdebug emits cachegrind files,
 * php-spx emits JSON reports and XHProf / Tideways emit JSON call edges.
 */

import fs from "node:fs/promises";
import type { PerfConfig } from "../../types/config.js";
import { findExecutable } from "../capability.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { parseCachegrindFile } from "../parsers/cachegrind.js";
import { parsePhpSpyFolded } from "../parsers/phpspy.js";
import { parseSpx } from "../parsers/spx.js";
import { parseXhprof } from "../parsers/xhprof.js";
import {
  checkPhpSpyAttach,
  ensurePhpTarget,
  expandFpmWorkers,
  runPhpSpy,
  runPhpSpySnapshot,
  runPhpSpx,
  runXdebug,
  runXhprof,
} from "../tools/php.js";
import type {
  CallProfile,
  CpuProfile,
  MemoryProfile,
  PerfTarget,
  ThreadDump,
  ThreadEntry,
} from "../types.js";

/** Options for PhpProfiler */
export interface PhpProfilerOptions {
  config?: Partial<PerfConfig>;
}

function callProfileToCpu(profile: CallProfile, tool: CpuProfile["tool"]): CpuProfile {
  const total = profile.functions.reduce((sum, entry) => sum + entry.selfMs, 0);
  const denominator = total === 0 ? 1 : total;
  return {
    tool,
    durationMs: total,
    sampleCount: profile.functions.length,
    foldedStacks: profile.functions.map(
      (entry) => `${entry.function} ${Math.max(1, Math.round(entry.selfMs))}`,
    ),
    hotSpots: profile.functions
      .map((entry) => ({
        symbol: entry.function,
        percentage: (entry.selfMs / denominator) * 100,
        selfPercentage: (entry.selfMs / denominator) * 100,
      }))
      .sort((a, b) => b.percentage - a.percentage)
      .slice(0, 50),
  };
}

function foldedToThreads(stacks: string[], limit = 200): ThreadEntry[] {
  return stacks.slice(0, limit).map((line, index) => {
    const withoutCount = line.replace(/\s+\d+$/, "");
    const frames = withoutCount
      .split(";")
      .map((frame) => frame.trim())
      .filter((frame) => frame !== "")
      .reverse()
      .map((frame) => ({ line: frame }));
    return {
      name: `php-worker-${index + 1}`,
      id: String(index + 1),
      state: "RUNNABLE",
      native: false,
      frames,
    };
  });
}

/** PHP performance analysis facade */
export class PhpProfiler {
  private readonly config: Partial<PerfConfig>;

  constructor(options: PhpProfilerOptions = {}) {
    this.config = options.config ?? {};
  }

  private toolOptions(): { timeout?: number; toolPaths?: Record<string, string> } {
    return {
      ...(this.config.timeout === undefined ? {} : { timeout: this.config.timeout }),
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
    };
  }

  private requireConsent(tool: string): void {
    if (this.config.allowDestructive !== true) {
      throw new PerfError(
        PerfErrorCode.PermissionDenied,
        `${tool} has high overhead and requires explicit consent`,
        [
          "Re-run with --allow-destructive and --yes.",
          "Use phpspy or php-spx for lower overhead sampling.",
        ],
      );
    }
  }

  /** Detect phpspy and Xdebug availability */
  async detect(): Promise<{ phpspy: boolean; xdebug: boolean }> {
    const phpspy = findExecutable("phpspy", {
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
    });
    const php = findExecutable("php", {
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
    });
    return { phpspy: phpspy !== undefined, xdebug: php !== undefined };
  }

  /** Check phpspy attach capability including ptrace */
  async checkAttach(): Promise<{
    available: boolean;
    reason?: string;
    suggestions: string[];
  }> {
    return checkPhpSpyAttach(this.toolOptions());
  }

  /** CPU profile: phpspy first, Xdebug cachegrind as the wrapped fallback */
  async cpu(
    target: PerfTarget,
    options: {
      durationMs?: number;
      rate?: number;
      command?: string[];
      outputDir?: string;
    } = {},
  ): Promise<CpuProfile> {
    ensurePhpTarget(target);
    try {
      const workers = await expandFpmWorkers(target.pid);
      const worker = workers[0] ?? target.pid;
      const { foldedStacks } = await runPhpSpy(worker, {
        ...this.toolOptions(),
        ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
        ...(options.rate === undefined ? {} : { rate: options.rate }),
      });
      return parsePhpSpyFolded(foldedStacks);
    } catch (error) {
      if (options.command === undefined || options.command.length === 0) {
        throw error;
      }
      return this.xdebug(options.command, {
        ...(options.outputDir === undefined ? {} : { outputDir: options.outputDir }),
      });
    }
  }

  /** Stack snapshot across PHP-FPM workers */
  async dump(target: PerfTarget): Promise<ThreadDump> {
    ensurePhpTarget(target);
    const workers = await expandFpmWorkers(target.pid);
    const stacks: string[] = [];
    for (const worker of workers.slice(0, 8)) {
      const { foldedStacks } = await runPhpSpySnapshot(worker, this.toolOptions());
      stacks.push(...foldedStacks);
    }
    if (stacks.length === 0) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "phpspy returned no stacks",
        ["Check that the worker is serving requests during sampling."],
      );
    }
    return {
      timestamp: new Date(),
      threads: foldedToThreads(stacks),
      deadlocks: [],
    };
  }

  /** Memory profile through php-spx */
  async memory(
    command: string[],
    options: { outputDir?: string; timeout?: number } = {},
  ): Promise<MemoryProfile> {
    const { file } = await runPhpSpx(command, {
      ...this.toolOptions(),
      ...(options.outputDir === undefined ? {} : { outputDir: options.outputDir }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    const content = await fs.readFile(file, "utf8");
    return parseSpx(content).memory;
  }

  /** CPU profile through Xdebug cachegrind output */
  async xdebug(
    command: string[],
    options: { outputDir?: string; timeout?: number } = {},
  ): Promise<CpuProfile> {
    this.requireConsent("xdebug");
    const { file } = await runXdebug(command, {
      ...this.toolOptions(),
      ...(options.outputDir === undefined ? {} : { outputDir: options.outputDir }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    const content = await fs.readFile(file, "utf8");
    const profile = parseCachegrindFile(content, { timeUnit: "us" });
    return callProfileToCpu(profile, "xdebug");
  }

  /** CPU + memory view through php-spx */
  async spx(
    command: string[],
    options: { outputDir?: string } = {},
  ): Promise<{ cpu: CpuProfile; memory: MemoryProfile }> {
    const { file } = await runPhpSpx(command, {
      ...this.toolOptions(),
      ...(options.outputDir === undefined ? {} : { outputDir: options.outputDir }),
    });
    const content = await fs.readFile(file, "utf8");
    return parseSpx(content);
  }

  /** Call profile through XHProf / Tideways */
  async xhprof(
    command: string[],
    options: { outputFile?: string } = {},
  ): Promise<CallProfile> {
    const { file } = await runXhprof(command, {
      ...this.toolOptions(),
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
    });
    const content = await fs.readFile(file, "utf8");
    return parseXhprof(content);
  }
}
