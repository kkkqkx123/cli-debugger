/**
 * ThreadDumper — jstack thread dump analysis
 */

import type { PerfConfig } from "../../types/config.js";
import { countThreadStates, parseThreadDump } from "../parsers/jvm/jstack.js";
import { ensureJvmTarget, runJdkTool } from "../tools/jdk.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { PerfTarget, ThreadDump, ThreadState } from "../types/index.js";

/** Options for ThreadDumper */
export interface ThreadDumperOptions {
  /** Command runner for daemon / SSH execution */
  runner?: ExternalCommandRunner;
  config?: Partial<PerfConfig>;
}

/** Options for a single dump */
export interface ThreadDumpOptions {
  onlyDeadlocks?: boolean;
  timeout?: number;
  maxOutputBytes?: number;
}

/** Options for repeated sampling */
export interface ThreadSeriesOptions {
  count?: number;
  intervalMs?: number;
  timeout?: number;
}

/** JVM thread dump backed by jstack -l */
export class ThreadDumper {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: ThreadDumperOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  /** Full thread dump including lock info and deadlock detection */
  async dump(
    target: PerfTarget,
    options: ThreadDumpOptions = {},
  ): Promise<ThreadDump> {
    ensureJvmTarget(target);
    const result = await runJdkTool(
      "jstack",
      target,
      ["-l", String(target.pid)],
      {
        ...((options.timeout ?? this.config.timeout === undefined)
          ? {}
          : { timeout: options.timeout ?? this.config.timeout }),
        ...((options.maxOutputBytes ?? this.config.maxOutputBytes === undefined)
          ? {}
          : {
              maxOutputBytes:
                options.maxOutputBytes ?? this.config.maxOutputBytes,
            }),
        ...(this.config.jdkHome === undefined
          ? {}
          : { jdkHome: this.config.jdkHome }),
        ...(this.config.toolPaths === undefined
          ? {}
          : { toolPaths: this.config.toolPaths }),
        ...(this.runner === undefined ? {} : { runner: this.runner }),
      },
    );
    const parsed = parseThreadDump(result.stdout);
    if (options.onlyDeadlocks === true) {
      return { ...parsed, threads: [] };
    }
    return parsed;
  }

  /** Thread state counts for report aggregation */
  async stateStats(
    target: PerfTarget,
    options: ThreadDumpOptions = {},
  ): Promise<Array<{ state: ThreadState; count: number }>> {
    const dump = await this.dump(target, options);
    return countThreadStates(dump);
  }

  /** Repeated dumps for hang analysis (default 3 samples, 3s apart) */
  async series(
    target: PerfTarget,
    options: ThreadSeriesOptions = {},
  ): Promise<ThreadDump[]> {
    const count = options.count ?? 3;
    const intervalMs = options.intervalMs ?? 3000;
    if (!Number.isInteger(count) || count <= 0) {
      throw new Error("Thread series count must be a positive integer");
    }
    const dumps: ThreadDump[] = [];
    for (let index = 0; index < count; index += 1) {
      dumps.push(
        await this.dump(target, {
          ...(options.timeout === undefined
            ? {}
            : { timeout: options.timeout }),
        }),
      );
      if (index + 1 < count && intervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    return dumps;
  }
}
