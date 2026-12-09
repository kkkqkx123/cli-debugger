/**
 * HeapAnalyzer — jmap / jcmd heap analysis
 *
 * summary combines `jcmd GC.heap_info`, `VM.flags` and `VM.version` with one
 * `jstat -gc` sample for generation capacities. histogram wraps
 * `jmap -histo[:live]`, dump wraps `jmap -dump:format=b`.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { PerfConfig } from "../../types/config.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { buildHeapSummary } from "../parsers/jvm/jmap-heap.js";
import { parseHisto } from "../parsers/jvm/jmap-histo.js";
import { parseJstatGc } from "../parsers/jvm/jstat.js";
import { ensureJvmTarget, runJdkTool } from "../tools/jdk.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type {
  HeapGeneration,
  HeapSummary,
  HistogramResult,
  PerfTarget,
} from "../types/index.js";

/** Options for HeapAnalyzer */
export interface HeapAnalyzerOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for histogram collection */
export interface HistogramOptions {
  live?: boolean;
  top?: number;
  baseline?: HistogramResult;
  timeout?: number;
  maxOutputBytes?: number;
}

/** Options for heap dump collection */
export interface HeapDumpOptions {
  file?: string;
  live?: boolean;
  timeout?: number;
}

/** Result of a heap dump */
export interface HeapDumpResult {
  file: string;
  sizeBytes: number;
  durationMs: number;
}

/** JVM heap analysis backed by jmap / jcmd / jstat */
export class HeapAnalyzer {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: HeapAnalyzerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  private toolOptions(extra?: {
    timeout?: number;
    maxOutputBytes?: number;
    allowDestructive?: boolean;
  }): {
    timeout?: number;
    maxOutputBytes?: number;
    allowDestructive?: boolean;
    jdkHome?: string;
    toolPaths?: Record<string, string>;
    runner?: ExternalCommandRunner;
  } {
    return {
      ...((extra?.timeout ?? this.config.timeout === undefined)
        ? {}
        : { timeout: extra?.timeout ?? this.config.timeout }),
      ...((extra?.maxOutputBytes ?? this.config.maxOutputBytes === undefined)
        ? {}
        : {
            maxOutputBytes: extra?.maxOutputBytes ?? this.config.maxOutputBytes,
          }),
      ...((extra?.allowDestructive ??
      this.config.allowDestructive === undefined)
        ? {}
        : {
            allowDestructive:
              extra?.allowDestructive ?? this.config.allowDestructive,
          }),
      ...(this.config.jdkHome === undefined
        ? {}
        : { jdkHome: this.config.jdkHome }),
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    };
  }

  /** Heap configuration and usage summary via jcmd plus one jstat sample */
  async summary(target: PerfTarget): Promise<HeapSummary> {
    ensureJvmTarget(target);
    const startedAt = Date.now();
    void startedAt;
    const [heapInfo, vmFlags, vmVersion, gcRow] = await Promise.all([
      runJdkTool("jcmd", target, [String(target.pid), "GC.heap_info"], {
        ...this.toolOptions({}),
      }),
      runJdkTool("jcmd", target, [String(target.pid), "VM.flags"], {
        ...this.toolOptions({}),
      }),
      runJdkTool("jcmd", target, [String(target.pid), "VM.version"], {
        ...this.toolOptions({}),
      }),
      runJdkTool("jstat", target, ["-gc", String(target.pid)], {
        ...this.toolOptions({}),
      }),
    ]);
    const samples = parseJstatGc(gcRow.stdout);
    const sample = samples[0];
    const generations: HeapGeneration[] =
      sample === undefined
        ? []
        : [
            {
              name: "Eden",
              used: Math.round(sample.eu * 1024),
              capacity: Math.round(sample.ec * 1024),
            },
            {
              name: "Old",
              used: Math.round(sample.ou * 1024),
              capacity: Math.round(sample.oc * 1024),
            },
            {
              name: "Survivor",
              used: Math.round((sample.s0u + sample.s1u) * 1024),
              capacity: Math.round((sample.s0c + sample.s1c) * 1024),
            },
          ];
    return buildHeapSummary({
      heapInfoOutput: heapInfo.stdout,
      vmFlagsOutput: vmFlags.stdout,
      vmVersionOutput: vmVersion.stdout,
      generations,
    });
  }

  /** Object histogram via jmap -histo */
  async histogram(
    target: PerfTarget,
    options: HistogramOptions = {},
  ): Promise<HistogramResult> {
    ensureJvmTarget(target);
    if (options.live === true && this.config.allowDestructive !== true) {
      throw new PerfError(
        PerfErrorCode.PermissionDenied,
        "Live histogram triggers a full GC and requires allowDestructive",
        [
          "Set plugins.perf.allowDestructive to true and confirm the pause is acceptable.",
          "Use histogram() without live for a non-intrusive snapshot.",
        ],
      );
    }
    const args =
      options.live === true
        ? ["-histo:live", String(target.pid)]
        : ["-histo", String(target.pid)];
    const result = await runJdkTool("jmap", target, args, {
      ...this.toolOptions({
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
        ...(options.maxOutputBytes === undefined
          ? {}
          : { maxOutputBytes: options.maxOutputBytes }),
      }),
    });
    const parsed = parseHisto(result.stdout, {
      ...(options.top === undefined ? {} : { top: options.top }),
    });
    if (options.baseline !== undefined) {
      return { ...parsed, baseline: options.baseline };
    }
    return parsed;
  }

  /** Heap dump via jmap -dump:format=b (requires allowDestructive) */
  async dump(
    target: PerfTarget,
    options: HeapDumpOptions = {},
  ): Promise<HeapDumpResult> {
    ensureJvmTarget(target);
    if (this.config.allowDestructive !== true) {
      throw new PerfError(
        PerfErrorCode.PermissionDenied,
        "Heap dump may pause the JVM and requires allowDestructive",
        [
          "Set plugins.perf.allowDestructive to true and confirm the pause is acceptable.",
          "Choose an output directory with enough free disk space.",
        ],
      );
    }
    const outputDir = this.config.outputDir ?? ".";
    const file =
      options.file ??
      path.join(outputDir, `heap-${target.pid}-${Date.now()}.hprof`);
    const startedAt = Date.now();
    const dumpArg =
      options.live === true
        ? `live,format=b,file=${file}`
        : `format=b,file=${file}`;
    await runJdkTool("jmap", target, [`-dump:${dumpArg}`, String(target.pid)], {
      ...this.toolOptions({
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      }),
    });
    let sizeBytes = 0;
    try {
      const stat = await fs.stat(file);
      sizeBytes = stat.size;
    } catch {
      // Leave sizeBytes as 0 when the dump file is not visible locally
    }
    return { file, sizeBytes, durationMs: Date.now() - startedAt };
  }

  /** Convenience combination of summary and histogram */
  async inspect(target: PerfTarget): Promise<{
    summary: HeapSummary;
    histogram: HistogramResult;
  }> {
    const [summary, histogram] = await Promise.all([
      this.summary(target),
      this.histogram(target),
    ]);
    return { summary, histogram };
  }
}
