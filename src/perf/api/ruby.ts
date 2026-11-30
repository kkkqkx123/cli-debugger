/**
 * RubyProfiler — rbspy attach plus launch-wrapped profilers
 *
 * cpu and dump require ptrace attach through rbspy; stackprof, ruby-prof
 * and memory_profiler wrap the program launch and work without attach.
 */

import fs from "node:fs/promises";
import type { PerfConfig } from "../../types/config.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { parseCachegrindFile } from "../parsers/cachegrind.js";
import { parseRbSpyDump } from "../parsers/rbspy.js";
import { parseSpeedscope } from "../parsers/speedscope.js";
import { parseStackprof } from "../parsers/stackprof.js";
import {
  checkRbSpyAttach,
  ensureRubyTarget,
  runMemoryProfiler,
  runRbSpyDump,
  runRbSpyRecord,
  runRubyProf,
  runStackProf,
} from "../tools/ruby.js";
import type {
  CallProfile,
  CpuProfile,
  MemoryProfile,
  PerfTarget,
  ThreadDump,
} from "../types.js";

/** Options for RubyProfiler */
export interface RubyProfilerOptions {
  config?: Partial<PerfConfig>;
}

/** Result of a launch-wrapped instrumentation run */
export type RubyInstrumentResult =
  | { tool: "stackprof"; profile: CpuProfile }
  | { tool: "ruby-prof"; profile: CallProfile }
  | { tool: "memory_profiler"; profile: MemoryProfile };

const MEMORY_SECTION = /allocated memory by (?:location|file|gem)/i;
const MEMORY_ROW = /^\s*([\d,]+)\s+(.+?)\s*$/;

/** Parse a memory_profiler report into a MemoryProfile */
export function parseMemoryProfilerReport(output: string): MemoryProfile {
  const rows: Array<{ location: string; sizeBytes: number }> = [];
  let inSection = false;
  for (const line of output.split("\n")) {
    if (MEMORY_SECTION.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection) {
      const trimmed = line.trim();
      if (trimmed === "" || /^-+$/.test(trimmed)) {
        continue;
      }
      if (/^[A-Za-z].*:$/.test(trimmed)) {
        inSection = false;
        continue;
      }
      const match = MEMORY_ROW.exec(line);
      if (match === null) {
        continue;
      }
      const bytes = Number.parseInt((match[1] ?? "0").replace(/,/g, ""), 10);
      const location = (match[2] ?? "").trim();
      if (Number.isNaN(bytes) || location === "") {
        continue;
      }
      rows.push({ location, sizeBytes: bytes });
    }
  }
  if (rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse memory_profiler report",
      [
        "Run `memory_profiler <script.rb>` and check the report format.",
        "Ensure the script allocates memory during the run.",
      ],
    );
  }
  rows.sort((a, b) => b.sizeBytes - a.sizeBytes);
  return {
    tool: "ruby-memory-profiler",
    peakBytes: rows.reduce((sum, row) => sum + row.sizeBytes, 0),
    topAllocs: rows.slice(0, 50).map((row) => ({
      location: row.location,
      sizeBytes: row.sizeBytes,
      count: 0,
    })),
    timeline: [],
  };
}

/** Ruby performance analysis facade */
export class RubyProfiler {
  private readonly config: Partial<PerfConfig>;

  constructor(options: RubyProfilerOptions = {}) {
    this.config = options.config ?? {};
  }

  private toolOptions(): { timeout?: number; toolPaths?: Record<string, string> } {
    return {
      ...(this.config.timeout === undefined ? {} : { timeout: this.config.timeout }),
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
    };
  }

  /** Check rbspy attach availability including ptrace permissions */
  async detect(): Promise<{ available: boolean; reason?: string; suggestions: string[] }> {
    return checkRbSpyAttach(this.toolOptions());
  }

  /** CPU profile through rbspy speedscope output */
  async cpu(
    target: PerfTarget,
    options: { durationMs?: number; outputFile?: string } = {},
  ): Promise<CpuProfile> {
    ensureRubyTarget(target);
    const { file } = await runRbSpyRecord(target.pid, {
      ...this.toolOptions(),
      durationMs: options.durationMs ?? 8000,
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
    });
    const content = await fs.readFile(file, "utf8");
    if (options.outputFile === undefined && this.config.keepArtifacts !== true) {
      await fs.rm(file, { force: true }).catch(() => undefined);
    }
    const parsed = parseSpeedscope(content);
    return {
      tool: "rbspy",
      durationMs: options.durationMs ?? parsed.durationMs,
      sampleCount: parsed.sampleCount,
      foldedStacks: parsed.foldedStacks,
      hotSpots: parsed.hotSpots,
    };
  }

  /** Stack dump of a running Ruby process */
  async dump(target: PerfTarget): Promise<ThreadDump> {
    ensureRubyTarget(target);
    const { stdout } = await runRbSpyDump(target.pid, this.toolOptions());
    return parseRbSpyDump(stdout);
  }

  /** Object / allocation report through memory_profiler */
  async memory(
    command: string[],
    options: { timeout?: number } = {},
  ): Promise<MemoryProfile> {
    const result = await runMemoryProfiler(command, {
      timeout: options.timeout ?? this.config.timeout ?? 120000,
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
    });
    return parseMemoryProfilerReport(`${result.stdout}\n${result.stderr}`);
  }

  /** CPU sampling through stackprof */
  async stackprof(
    command: string[],
    options: { mode?: "cpu" | "wall" | "object"; outputFile?: string; timeout?: number } = {},
  ): Promise<CpuProfile> {
    const { file } = await runStackProf(command, {
      ...this.toolOptions(),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    const content = await fs.readFile(file, "utf8");
    return parseStackprof(content);
  }

  /** Call profile through ruby-prof callgrind output */
  async rubyProf(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<CallProfile> {
    const { file } = await runRubyProf(command, {
      ...this.toolOptions(),
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    const content = await fs.readFile(file, "utf8");
    return parseCachegrindFile(content, { timeUnit: "ms" });
  }

  /** Dispatch a launch-wrapped instrumentation run */
  async instrument(
    command: string[],
    options: {
      tool?: "stackprof" | "ruby-prof" | "memory_profiler";
      mode?: "cpu" | "wall" | "object";
      outputFile?: string;
      timeout?: number;
    } = {},
  ): Promise<RubyInstrumentResult> {
    const tool = options.tool ?? "stackprof";
    if (tool === "ruby-prof") {
      return {
        tool: "ruby-prof",
        profile: await this.rubyProf(command, options),
      };
    }
    if (tool === "memory_profiler") {
      return {
        tool: "memory_profiler",
        profile: await this.memory(command, options),
      };
    }
    return {
      tool: "stackprof",
      profile: await this.stackprof(command, options),
    };
  }
}
