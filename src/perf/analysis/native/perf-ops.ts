/**
 * NativeProfiler collaborator: PerfOps
 */

import type { NativeContext } from "./context.js";
import { removeArtifact } from "../../store/artifacts.js";
import { parsePerfOffCpu } from "../../parsers/native/perf-offcpu.js";
import { parsePerfSchedReport } from "../../parsers/native/perf-sched.js";
import {
  ensurePerfAvailable,
  runPerfRecord,
  runPerfReport,
} from "../../tools/perf.js";
import { parsePerfReport } from "../../parsers/native/perf-report.js";
import type {
  CpuProfile,
  OffCpuProfile,
  PerfTarget,
  SchedulerAnalysis,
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

  /** Live stack dump via eu-stack (elfutils) */
}
