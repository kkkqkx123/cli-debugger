/**
 * PhpProfiler — phpspy, Xdebug, php-spx and XHProf
 *
 * phpspy attaches over ptrace and prints folded stacks, so PHP-FPM
 * masters are expanded to workers first. Xdebug emits cachegrind files,
 * php-spx emits JSON reports and XHProf / Tideways emit JSON call edges.
 */

import type { PerfConfig } from "../../types/config.js";
import { readArtifactText } from "../store/artifacts.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import { resolveExecutable } from "../runners/executable.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { parseCachegrindFile } from "../parsers/native/cachegrind.js";
import { parsePhpSpyFolded } from "../parsers/php/phpspy.js";
import { parseSpx } from "../parsers/php/spx.js";
import { parseXdebugTrace } from "../parsers/php/xdebug-trace.js";
import { parseXhprof } from "../parsers/php/xhprof.js";
import {
  checkPhpSpyAttach,
  ensurePhpTarget,
  expandFpmWorkers,
  runPhpSpy,
  runPhpSpySnapshot,
  runPhpSpx,
  runXdebug,
  runXdebugTrace,
  runXhprof,
} from "../tools/php.js";
import type {
  CallProfile,
  CpuProfile,
  MemoryProfile,
  PerfTarget,
  ThreadDump,
  ThreadEntry,
} from "../types/index.js";

/** Options for PhpProfiler */
export interface PhpProfilerOptions {
  config?: Partial<PerfConfig>;
  /** Command runner override for daemon / SSH execution */
  runner?: ExternalCommandRunner;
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
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: PhpProfilerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  private toolOptions(): {
    timeout?: number;
    toolPaths?: Record<string, string>;
    runner?: ExternalCommandRunner;
  } {
    return {
      ...(this.config.timeout === undefined ? {} : { timeout: this.config.timeout }),
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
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

  /** Detect phpspy and PHP extensions (Xdebug / SPX) */
  async detect(): Promise<{ phpspy: boolean; xdebug: boolean; spx: boolean }> {
    const phpspy = resolveExecutable("phpspy", {
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const php = resolveExecutable("php", {
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    let xdebug = false;
    let spx = false;
    if (php !== undefined) {
      try {
        const result = await (this.runner ?? new LocalCommandRunner()).run(php, ["-m"], {
          timeout: this.config.timeout ?? 5000,
        });
        const modules = result.stdout.toLowerCase();
        xdebug = /\bxdebug\b/.test(modules);
        spx = /\bspx\b/.test(modules);
      } catch {
        // Extension detection is best effort; keep both flags false.
      }
    }
    return { phpspy: phpspy !== undefined, xdebug, spx };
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
      const workers = await expandFpmWorkers(target.pid, this.toolOptions());
      if (workers.length > 1) {
        throw new PerfError(
          PerfErrorCode.InvalidTarget,
          `PHP-FPM master ${target.pid} has ${workers.length} workers`,
          [
            `Pass --pid with one worker: ${workers.slice(0, 10).join(", ")}.`,
            "Sampling a master PID is ambiguous; select a single worker explicitly.",
          ],
        );
      }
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
    const workers = await expandFpmWorkers(target.pid, this.toolOptions());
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
    const content = await readArtifactText(this.runner, file);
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
    const content = await readArtifactText(this.runner, file);
    const profile = parseCachegrindFile(content, { timeUnit: "us" });
    return callProfileToCpu(profile, "xdebug");
  }

  /** Function-level call profile through the Xdebug trace mode */
  async trace(
    command: string[],
    options: { outputDir?: string; timeout?: number } = {},
  ): Promise<CallProfile> {
    this.requireConsent("xdebug-trace");
    const { file } = await runXdebugTrace(command, {
      ...this.toolOptions(),
      ...(options.outputDir === undefined ? {} : { outputDir: options.outputDir }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    const content = await readArtifactText(this.runner, file);
    return parseXdebugTrace(content, { file });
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
    const content = await readArtifactText(this.runner, file);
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
    const content = await readArtifactText(this.runner, file);
    return parseXhprof(content);
  }
}
