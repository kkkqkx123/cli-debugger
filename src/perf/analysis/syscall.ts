/**
 * SyscallTracer — system-call and dynamic tracing
 *
 * summary wraps `strace -c -p`, librarySummary wraps `ltrace -c -p`
 * and trace runs user bpftrace scripts. All script execution uses
 * rawArgs over spawn, never a shell.
 */

import type { PerfConfig } from "../../types/config.js";
import { parseStraceSummary } from "../parsers/native/strace-summary.js";
import {
  runBcc,
  runBpftrace,
  runLtraceSummary,
  runStraceSummary,
} from "../tools/syscall.js";
import type { PerfTarget, SyscallSummary } from "../types/index.js";

/** Options for SyscallTracer */
export interface SyscallTracerOptions {
  config?: Partial<PerfConfig>;
}

/** Options for summary collection */
export interface SyscallSummaryOptions {
  durationMs?: number;
  followFork?: boolean;
  timeout?: number;
}

/** System-call tracing backed by strace / ltrace / bpftrace */
export class SyscallTracer {
  private readonly config: Partial<PerfConfig>;

  constructor(options: SyscallTracerOptions = {}) {
    this.config = options.config ?? {};
  }

  private toolPaths(): Record<string, string> | undefined {
    return this.config.toolPaths;
  }

  private timeoutFor(explicit?: number): number {
    return explicit ?? this.config.timeout ?? 30000;
  }

  /** strace -c summary for a live PID */
  async summary(
    target: PerfTarget,
    options: SyscallSummaryOptions = {},
  ): Promise<SyscallSummary> {
    const durationMs = options.durationMs ?? 5000;
    const result = await runStraceSummary(target.pid, {
      durationMs,
      followFork: options.followFork ?? false,
      timeout: this.timeoutFor(options.timeout) + durationMs,
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    return parseStraceSummary(`${result.stdout}\n${result.stderr}`, {
      durationMs,
      tool: "strace",
    });
  }

  /** ltrace -c summary for a live PID */
  async librarySummary(
    target: PerfTarget,
    options: SyscallSummaryOptions = {},
  ): Promise<SyscallSummary> {
    const durationMs = options.durationMs ?? 5000;
    const result = await runLtraceSummary(target.pid, {
      durationMs,
      timeout: this.timeoutFor(options.timeout) + durationMs,
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    return parseStraceSummary(`${result.stdout}\n${result.stderr}`, {
      durationMs,
      tool: "ltrace",
    });
  }

  /** Run a bpftrace probe script and return its output */
  async trace(
    script: string,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<string> {
    return runBpftrace(script, {
      durationMs: options.durationMs ?? 5000,
      timeout: this.timeoutFor(options.timeout),
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
  }

  /** Run a bcc tool (offcputime / biolatency / profile) and return output */
  async bcc(
    tool: string,
    args: string[],
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<string> {
    return runBcc(tool, args, {
      durationMs: options.durationMs ?? 5000,
      timeout: this.timeoutFor(options.timeout),
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
  }
}
