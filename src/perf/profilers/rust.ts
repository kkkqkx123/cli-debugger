/**
 * RustProfiler — pprof-rs, cargo flamegraph, criterion and DHAT
 *
 * CPU and heap profiles reuse the pprof HTTP fetch path because pprof-rs
 * exposes the same endpoints as Go. Flame graphs and benchmarks run the
 * local cargo toolchain; DHAT wraps the program launch.
 */

import fs from "node:fs/promises";
import type { PerfConfig } from "../../types/config.js";
import { readArtifactText } from "../store/artifacts.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { resolveExecutable } from "../runners/executable.js";
import { parseCriterionBenchmarks } from "../parsers/common/criterion.js";
import { parseDhat } from "../parsers/native/dhat.js";
import { CpuProfiler } from "../analysis/cpu.js";
import { GoProfiler } from "./go.js";
import { ensureRustTarget, probeRustPprof, runCargoFlamegraph, runCriterionBench, runDhat, scanCriterionFiles } from "../tools/rust.js";
import { resolvePprofEndpoint } from "../tools/go-pprof.js";
import type { CallProfile, CpuProfile, MemoryProfile, PerfTarget } from "../types/index.js";

/** Options for RustProfiler */
export interface RustProfilerOptions {
  config?: Partial<PerfConfig>;
  /** Command runner override for daemon / SSH execution */
  runner?: ExternalCommandRunner;
}

/** Size units emitted by go tool pprof */
const SIZE_PATTERN = /^([\d.]+)\s*(B|kB|KB|MB|GB)?/i;

function parseByteSize(raw: string): number {
  const match = SIZE_PATTERN.exec(raw.trim());
  if (match === null) {
    return 0;
  }
  const value = Number.parseFloat(match[1] ?? "0");
  if (Number.isNaN(value)) {
    return 0;
  }
  const unit = (match[2] ?? "B").toLowerCase();
  if (unit === "kb") {
    return value * 1024;
  }
  if (unit === "mb") {
    return value * 1024 * 1024;
  }
  if (unit === "gb") {
    return value * 1024 * 1024 * 1024;
  }
  return value;
}

/** Rust performance analysis facade */
export class RustProfiler {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: RustProfilerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  /** Probe whether the target exposes pprof-rs endpoints */
  async detect(
    target: PerfTarget,
    options: { endpoint?: string; timeout?: number } = {},
  ): Promise<{ endpoint: string; enabled: boolean }> {
    const endpoint = resolvePprofEndpoint(target, {
      ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
    });
    const enabled = await probeRustPprof(endpoint, options.timeout ?? 5000);
    return { endpoint, enabled };
  }

  /** CPU profile via pprof-rs, falling back to perf when available */
  async cpu(
    target: PerfTarget,
    options: { durationMs?: number; endpoint?: string; top?: number; timeout?: number } = {},
  ): Promise<CpuProfile> {
    ensureRustTarget(target);
    const durationMs = options.durationMs ?? 5000;
    try {
      const go = new GoProfiler({ config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) });
      const profile = await go.cpu(target, {
        durationMs,
        ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
        ...(options.top === undefined ? {} : { top: options.top }),
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      });
      return {
        tool: "pprof-rs",
        durationMs: profile.durationMs,
        sampleCount: profile.hotSpots.length,
        foldedStacks: profile.foldedStacks,
        hotSpots: profile.hotSpots.map((entry) => ({
          symbol: entry.function,
          percentage: entry.flatPercent,
        })),
      };
    } catch (error) {
      const perf = resolveExecutable("perf", {
        ...(this.config.toolPaths === undefined
          ? {}
          : { toolPaths: this.config.toolPaths }),
        ...(this.runner === undefined ? {} : { runner: this.runner }),
      });
      if (perf === undefined) {
        throw error;
      }
      return new CpuProfiler({ config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }).profile(target, {
        durationMs,
        ...(this.config.outputDir === undefined
          ? {}
          : { outputDir: this.config.outputDir }),
      });
    }
  }

  /** Heap profile via pprof-rs (jemalloc / system allocator) */
  async heap(
    target: PerfTarget,
    options: { top?: number; endpoint?: string; timeout?: number } = {},
  ): Promise<MemoryProfile> {
    ensureRustTarget(target);
    const go = new GoProfiler({ config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) });
    const profile = await go.heap(target, {
      top: options.top ?? 20,
      ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    const topAllocs = profile.hotSpots
      .slice(0, options.top ?? 20)
      .map((entry) => ({
        location: entry.function,
        sizeBytes: parseByteSize(entry.flat),
        count: 0,
      }));
    return {
      tool: "pprof-rs",
      peakBytes: topAllocs.reduce((sum, entry) => sum + entry.sizeBytes, 0),
      topAllocs,
      timeline: [],
    };
  }

  /** CPU flame graph through cargo flamegraph (perf backend) */
  async flamegraph(
    pid: number,
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<{ file: string; foldedStacks: string[] }> {
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid PID: ${String(pid)}`,
        ["Provide a positive integer PID."],
      );
    }
    const result = await runCargoFlamegraph(pid, {
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(options.timeout === undefined
        ? this.config.timeout === undefined
          ? {}
          : { timeout: this.config.timeout }
        : { timeout: options.timeout }),
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    return { file: result.file, foldedStacks: [] };
  }

  /** Run criterion benchmarks and parse estimates.json files under target/criterion */
  async bench(
    cwd: string = process.cwd(),
    options: { timeout?: number } = {},
  ): Promise<CallProfile> {
    const result = await runCriterionBench(cwd, {
      ...(options.timeout === undefined
        ? this.config.timeout === undefined
          ? {}
          : { timeout: this.config.timeout }
        : { timeout: options.timeout }),
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `cargo bench failed${detail === "" ? "" : `: ${detail}`}`,
        ["Fix the benchmark build errors and retry."],
      );
    }
    const files = await scanCriterionFiles(cwd);
    if (files.length === 0) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "No criterion estimates were produced",
        [
          "Add criterion as a dev-dependency and define benchmarks.",
          "Check target/criterion for estimates.json files.",
        ],
      );
    }
    const entries = await Promise.all(
      files.map(async (entry) => ({
        name: entry.name,
        input: await fs.readFile(entry.file, "utf8"),
      })),
    );
    return parseCriterionBenchmarks(entries);
  }

  /** Allocation trace through valgrind DHAT */
  async dhat(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<MemoryProfile> {
    const result = await runDhat(command, {
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(options.timeout === undefined
        ? this.config.timeout === undefined
          ? {}
          : { timeout: this.config.timeout }
        : { timeout: options.timeout }),
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const content = await readArtifactText(this.runner, result.file);
    return parseDhat(content);
  }
}
