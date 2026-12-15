/**
 * NativeProfiler collaborator: PerfOps
 */

import type { NativeContext } from "./context.js";
import { removeArtifact } from "../../store/artifacts.js";
import { parsePerfOffCpu } from "../../parsers/native/perf-offcpu.js";
import { parsePerfSchedReport } from "../../parsers/native/perf-sched.js";
import { parsePerfAnnotate } from "../../parsers/native/perf-annotate.js";
import { parsePerfScript } from "../../parsers/native/perf-script.js";
import { parsePerfTrace } from "../../parsers/native/perf-trace.js";
import {
  ensurePerfAvailable,
  runPerfAnnotate,
  runPerfRecord,
  runPerfReport,
  runPerfScript,
  runPerfTrace,
} from "../../tools/perf.js";
import { parsePerfReport } from "../../parsers/native/perf-report.js";
import { PerfError, PerfErrorCode } from "../../errors.js";
import type {
  AnnotateResult,
  CpuProfile,
  OffCpuProfile,
  PerfTarget,
  SchedulerAnalysis,
  ScriptExport,
  TraceTimeline,
} from "../../types/index.js";

export class PerfOps {
  constructor(private readonly ctx: NativeContext) {}

  async c2c(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<string> {
    const { runPerfC2c, runPerfReport } = await import("../../tools/perf.js");
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runPerfC2c(target.pid, {
      durationMs,
      timeout: this.ctx.timeoutFor(options.timeout) + durationMs,
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
    });
    try {
      const report = await runPerfReport(dataFile, {
        timeout: this.ctx.timeoutFor(options.timeout),
        ...(this.ctx.toolPaths() === undefined
          ? {}
          : { toolPaths: this.ctx.toolPaths() }),
      });
      await removeArtifact(this.ctx.runner, dataFile);
      return `${report.stdout}\n${report.stderr}`.trim();
    } catch (error) {
      await removeArtifact(this.ctx.runner, dataFile);
      throw error;
    }
  }

  /** Live stack capture via gdb batch mode (no debug session needed) */

  async offCpu(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<OffCpuProfile> {
    await ensurePerfAvailable(
      this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() },
    );
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runPerfRecord(target.pid, {
      durationMs,
      frequency: 99,
      callGraph: true,
      outputDir: this.ctx.config.outputDir ?? ".",
      timeout: this.ctx.timeoutFor(options.timeout) + durationMs,
      extraArgs: ["-e", "sched:sched_switch"],
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
    });
    try {
      const report = await runPerfReport(dataFile, {
        folded: true,
        timeout: this.ctx.timeoutFor(options.timeout),
        ...(this.ctx.toolPaths() === undefined
          ? {}
          : { toolPaths: this.ctx.toolPaths() }),
      });
      const profile = parsePerfOffCpu(`${report.stdout}\n${report.stderr}`, {
        durationMs,
      });
      await removeArtifact(this.ctx.runner, dataFile);
      return profile;
    } catch (error) {
      await removeArtifact(this.ctx.runner, dataFile);
      throw error;
    }
  }

  /** Symbol quality for a sampled profile (unknown-frame ratio) */

  async perfMem(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<CpuProfile> {
    const { runPerfMemRecord, runPerfMemReport } =
      await import("../../tools/perf.js");
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runPerfMemRecord(target.pid, {
      durationMs,
      timeout: this.ctx.timeoutFor(options.timeout) + durationMs,
      outputDir: this.ctx.config.outputDir,
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
    });
    try {
      const report = await runPerfMemReport(dataFile, {
        timeout: this.ctx.timeoutFor(options.timeout),
        ...(this.ctx.toolPaths() === undefined
          ? {}
          : { toolPaths: this.ctx.toolPaths() }),
      });
      const profile = parsePerfReport(`${report.stdout}\n${report.stderr}`, {
        durationMs,
      });
      await removeArtifact(this.ctx.runner, dataFile);
      return profile;
    } catch (error) {
      await removeArtifact(this.ctx.runner, dataFile);
      throw error;
    }
  }

  /** Scheduler latency analysis via `perf sched record/report` */

  async perfSched(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<SchedulerAnalysis> {
    const { runPerfSchedRecord, runPerfSchedReport } =
      await import("../../tools/perf.js");
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runPerfSchedRecord(target.pid, {
      durationMs,
      timeout: this.ctx.timeoutFor(options.timeout) + durationMs,
      outputDir: this.ctx.config.outputDir,
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
    });
    try {
      const report = await runPerfSchedReport(dataFile, {
        timeout: this.ctx.timeoutFor(options.timeout),
        ...(this.ctx.toolPaths() === undefined
          ? {}
          : { toolPaths: this.ctx.toolPaths() }),
      });
      const analysis = parsePerfSchedReport(
        `${report.stdout}\n${report.stderr}`,
        { durationMs },
      );
      await removeArtifact(this.ctx.runner, dataFile);
      return analysis;
    } catch (error) {
      await removeArtifact(this.ctx.runner, dataFile);
      throw error;
    }
  }

  /** Resolve an existing perf.data file or record a short window for a PID */
  private async ensureDataSource(options: {
    dataFile?: string;
    pid?: number;
    durationMs?: number;
    timeout?: number;
  }): Promise<{ dataFile: string; cleanup: boolean }> {
    if (options.dataFile !== undefined && options.dataFile.trim() !== "") {
      return { dataFile: options.dataFile, cleanup: false };
    }
    if (options.pid === undefined) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "A perf.data file (--file) or a PID is required",
        [
          "Record first: perf record -g -p <pid> -- sleep 5",
          "Then pass the resulting perf.data with --file.",
        ],
      );
    }
    const durationMs = options.durationMs ?? 1000;
    const { dataFile } = await runPerfRecord(options.pid, {
      durationMs,
      frequency: 99,
      callGraph: true,
      ...(this.ctx.config.outputDir === undefined
        ? {}
        : { outputDir: this.ctx.config.outputDir }),
      timeout: this.ctx.timeoutFor(options.timeout) + durationMs,
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
      ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
    });
    return { dataFile, cleanup: this.ctx.config.keepArtifacts !== true };
  }

  /** Instruction/source level annotation from perf.data (or a fresh sample) */
  async annotate(
    options: {
      dataFile?: string;
      pid?: number;
      symbol?: string;
      durationMs?: number;
      timeout?: number;
    } = {},
  ): Promise<AnnotateResult> {
    const { dataFile, cleanup } = await this.ensureDataSource(options);
    try {
      const result = await runPerfAnnotate(dataFile, {
        timeout: this.ctx.timeoutFor(options.timeout),
        ...(options.symbol === undefined ? {} : { symbol: options.symbol }),
        ...(this.ctx.toolPaths() === undefined
          ? {}
          : { toolPaths: this.ctx.toolPaths() }),
        ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
      });
      return parsePerfAnnotate(`${result.stdout}\n${result.stderr}`, {
        durationMs: options.durationMs ?? 0,
      });
    } finally {
      if (cleanup) {
        await removeArtifact(this.ctx.runner, dataFile);
      }
    }
  }

  /** Export samples from perf.data as folded stacks or raw events */
  async perfScript(
    options: {
      dataFile?: string;
      pid?: number;
      mode?: "raw" | "folded";
      durationMs?: number;
      timeout?: number;
    } = {},
  ): Promise<ScriptExport> {
    const { dataFile, cleanup } = await this.ensureDataSource(options);
    try {
      const result = await runPerfScript(dataFile, {
        timeout: this.ctx.timeoutFor(options.timeout),
        ...(this.ctx.toolPaths() === undefined
          ? {}
          : { toolPaths: this.ctx.toolPaths() }),
        ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
      });
      return parsePerfScript(`${result.stdout}\n${result.stderr}`, {
        mode: options.mode ?? "folded",
        durationMs: options.durationMs ?? 0,
      });
    } finally {
      if (cleanup) {
        await removeArtifact(this.ctx.runner, dataFile);
      }
    }
  }

  /** Syscall timeline from `perf trace -p <pid>` */
  async perfTrace(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<TraceTimeline> {
    const durationMs = options.durationMs ?? 5000;
    const result = await runPerfTrace(target.pid, {
      durationMs,
      timeout: this.ctx.timeoutFor(options.timeout) + durationMs,
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
      ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
    });
    return parsePerfTrace(`${result.stdout}\n${result.stderr}`, { durationMs });
  }

  /** Live stack dump via eu-stack (elfutils) */
}
