/**
 * NativeProfiler — native enhanced analysis
 *
 * Wraps cachegrind (cache/branch), helgrind/drd (races and lock order),
 * perf off-CPU (waiting stacks) and symbol-quality checks for sampled
 * profiles without debug info.
 */

import fs from "node:fs/promises";
import type { PerfConfig } from "../../types/config.js";
import { parseCachegrind } from "../parsers/cachegrind.js";
import { parseHelgrind } from "../parsers/helgrind.js";
import { parsePerfOffCpu } from "../parsers/perf-offcpu.js";
import { runCachegrind, runHelgrind } from "../tools/valgrind.js";
import { ensurePerfAvailable, runPerfRecord, runPerfReport } from "../tools/perf.js";
import { parsePerfReport } from "../parsers/perf-report.js";
import type {
  CallProfile,
  LockProfile,
  OffCpuProfile,
  PerfTarget,
  SymbolQuality,
} from "../types.js";

/** Options for NativeProfiler */
export interface NativeProfilerOptions {
  config?: Partial<PerfConfig>;
}

/** Native enhanced analysis backed by valgrind and perf */
export class NativeProfiler {
  private readonly config: Partial<PerfConfig>;

  constructor(options: NativeProfilerOptions = {}) {
    this.config = options.config ?? {};
  }

  private timeoutFor(explicit?: number): number {
    return explicit ?? this.config.timeout ?? 120000;
  }

  private toolPaths(): Record<string, string> | undefined {
    return this.config.toolPaths;
  }

  /** Cache and branch-prediction analysis via cachegrind */
  async cachegrind(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<CallProfile & { cacheMissRate: number }> {
    const { file } = await runCachegrind(command, {
      timeout: this.timeoutFor(options.timeout),
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    const { LocalCommandRunner } = await import("../runner.js");
    const { findExecutable } = await import("../capability.js");
    const annotate =
      findExecutable("cg_annotate", {
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      }) ?? "cg_annotate";
    const runner = new LocalCommandRunner();
    const result = await runner.run(annotate, [file], {
      timeout: this.timeoutFor(options.timeout),
      rawArgs: true,
    });
    return parseCachegrind(`${result.stdout}\n${result.stderr}`);
  }

  /** Race and lock-order detection via helgrind */
  async helgrind(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<LockProfile> {
    const result = await runHelgrind(command, {
      variant: "helgrind",
      timeout: this.timeoutFor(options.timeout),
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    void options.outputFile;
    return parseHelgrind(`${result.stdout}\n${result.stderr}`, {
      tool: "helgrind",
    });
  }

  /** Race and lock-order detection via drd */
  async drd(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<LockProfile> {
    const result = await runHelgrind(command, {
      variant: "drd",
      timeout: this.timeoutFor(options.timeout),
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    void options.outputFile;
    return parseHelgrind(`${result.stdout}\n${result.stderr}`, { tool: "drd" });
  }

  /** False-sharing analysis via `perf c2c record` plus textual report */
  async c2c(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<string> {
    const { runPerfC2c, runPerfReport } = await import("../tools/perf.js");
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runPerfC2c(target.pid, {
      durationMs,
      timeout: this.timeoutFor(options.timeout) + durationMs,
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    try {
      const report = await runPerfReport(dataFile, {
        timeout: this.timeoutFor(options.timeout),
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      });
      const { default: fs } = await import("node:fs/promises");
      await fs.unlink(dataFile).catch(() => undefined);
      return `${report.stdout}\n${report.stderr}`.trim();
    } catch (error) {
      const { default: fs } = await import("node:fs/promises");
      await fs.unlink(dataFile).catch(() => undefined);
      throw error;
    }
  }

  /** Live stack capture via gdb batch mode (no debug session needed) */
  async gdbStack(
    target: PerfTarget,
    options: { timeout?: number } = {},
  ): Promise<string[]> {
    const { findExecutable } = await import("../capability.js");
    const gdb = findExecutable("gdb", {
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    if (gdb === undefined) {
      const { PerfError, PerfErrorCode } = await import("../errors.js");
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'gdb' was not found",
        ["Install gdb to capture stacks without a debug session.", "Use eu-stack or pstack as alternatives."],
      );
    }
    const { LocalCommandRunner } = await import("../runner.js");
    const result = await new LocalCommandRunner().run(
      gdb,
      ["-p", String(target.pid), "-batch", "-ex", "thread apply all bt"],
      { timeout: this.timeoutFor(options.timeout), rawArgs: true },
    );
    return `${result.stdout}\n${result.stderr}`
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("#") || line.startsWith("Thread"));
  }

  /** Symbolize addresses with addr2line against a binary with debug info */
  async symbolize(
    addresses: string[],
    options: { binary?: string; timeout?: number } = {},
  ): Promise<Array<{ address: string; location: string }>> {
    if (addresses.length === 0) {
      return [];
    }
    const { findExecutable } = await import("../capability.js");
    const addr2line = findExecutable("addr2line", {
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    if (addr2line === undefined || options.binary === undefined) {
      const { PerfError, PerfErrorCode } = await import("../errors.js");
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Symbolization needs addr2line and an unstripped binary",
        ["Rebuild with -g or use debuginfod for system libraries.", "Pass binary explicitly."],
      );
    }
    const { LocalCommandRunner } = await import("../runner.js");
    const result = await new LocalCommandRunner().run(
      addr2line,
      ["-e", options.binary, "-f", ...addresses],
      { timeout: this.timeoutFor(options.timeout), rawArgs: true },
    );
    const lines = result.stdout.split("\n").map((line) => line.trim());
    return addresses.map((address, index) => ({
      address,
      location: `${lines[index * 2] ?? "??"} ${lines[index * 2 + 1] ?? "??:0"}`,
    }));
  }

  /** Off-CPU sampling via perf sched switch tracing */
  async offCpu(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<OffCpuProfile> {
    await ensurePerfAvailable(
      this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() },
    );
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runPerfRecord(target.pid, {
      durationMs,
      frequency: 99,
      callGraph: true,
      outputDir: this.config.outputDir ?? ".",
      timeout: this.timeoutFor(options.timeout) + durationMs,
      extraArgs: ["-e", "sched:sched_switch"],
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    try {
      const report = await runPerfReport(dataFile, {
        folded: true,
        timeout: this.timeoutFor(options.timeout),
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      });
      const profile = parsePerfOffCpu(`${report.stdout}\n${report.stderr}`, {
        durationMs,
      });
      await fs.unlink(dataFile).catch(() => undefined);
      return profile;
    } catch (error) {
      await fs.unlink(dataFile).catch(() => undefined);
      throw error;
    }
  }

  /** Symbol quality for a sampled profile (unknown-frame ratio) */
  async symbolQuality(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<SymbolQuality> {
    const durationMs = options.durationMs ?? 3000;
    const { dataFile } = await runPerfRecord(target.pid, {
      durationMs,
      frequency: 99,
      callGraph: true,
      outputDir: this.config.outputDir ?? ".",
      timeout: this.timeoutFor(options.timeout) + durationMs,
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    try {
      const report = await runPerfReport(dataFile, {
        folded: true,
        timeout: this.timeoutFor(options.timeout),
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      });
      const profile = parsePerfReport(`${report.stdout}\n${report.stderr}`, {
        durationMs,
      });
      const totalSamples = profile.sampleCount;
      const unknownSamples = profile.hotSpots
        .filter((entry) => /unknown|\[unknown\]|0x[0-9a-f]+/i.test(entry.symbol))
        .reduce((sum, entry) => sum + Math.round((entry.percentage / 100) * totalSamples), 0);
      await fs.unlink(dataFile).catch(() => undefined);
      return {
        totalSamples,
        unknownSamples,
        unknownRatio: totalSamples === 0 ? 0 : unknownSamples / totalSamples,
        hasDebugInfo: unknownSamples < totalSamples * 0.3,
      };
    } catch (error) {
      await fs.unlink(dataFile).catch(() => undefined);
      throw error;
    }
  }
}
