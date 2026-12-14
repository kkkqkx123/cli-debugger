/**
 * RubyProfiler — rbspy attach plus launch-wrapped profilers
 *
 * cpu and dump require ptrace attach through rbspy; stackprof, ruby-prof
 * and memory_profiler wrap the program launch and work without attach.
 */

import type { PerfConfig } from "../../types/config.js";
import { readArtifactText, removeArtifact } from "../store/artifacts.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { parseCachegrindFile } from "../parsers/native/cachegrind.js";
import { parseRbSpyDump } from "../parsers/ruby/rbspy.js";
import { parseSpeedscope } from "../parsers/common/speedscope.js";
import { parseStackprof } from "../parsers/ruby/stackprof.js";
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
} from "../types/index.js";

/** Options for RubyProfiler */
export interface RubyProfilerOptions {
  config?: Partial<PerfConfig>;
  /** Command runner override for daemon / SSH execution */
  runner?: ExternalCommandRunner;
}

/** Result of a launch-wrapped instrumentation run */
export type RubyInstrumentResult =
  | { tool: "stackprof"; profile: CpuProfile }
  | { tool: "ruby-prof"; profile: CallProfile }
  | { tool: "memory_profiler"; profile: MemoryProfile };

const TOTAL_ALLOCATED = /Total allocated:\s*([\d,]+)\s*bytes/i;
const MEMORY_SECTION = /^allocated memory by (location|file|gem|class)/i;
const ANY_SECTION = /^allocated\s+\w+\s+by\s+\w+/i;
const MEMORY_ROW = /^\s*([\d,]+)\s+(.+?)\s*$/;

/** Parse a memory_profiler report into a MemoryProfile */
export function parseMemoryProfilerReport(output: string): MemoryProfile {
  const totalMatch = TOTAL_ALLOCATED.exec(output);
  const headerTotal =
    totalMatch === null
      ? undefined
      : Number.parseInt((totalMatch[1] ?? "0").replace(/,/g, ""), 10);

  // memory_profiler repeats the same totals across the by-gem / by-file /
  // by-location / by-class sections, so each section is parsed separately and
  // only one is used. Summing them all would multiply the real figures.
  const sections = new Map<string, Array<{ location: string; sizeBytes: number }>>();
  let current: string | undefined;

  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") {
      continue;
    }
    const section = MEMORY_SECTION.exec(trimmed);
    if (section !== null) {
      current = (section[1] ?? "").toLowerCase();
      if (!sections.has(current)) {
        sections.set(current, []);
      }
      continue;
    }
    if (ANY_SECTION.test(trimmed)) {
      current = undefined;
      continue;
    }
    if (/^-+$/.test(trimmed)) {
      continue;
    }
    if (current === undefined) {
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
    sections.get(current)?.push({ location, sizeBytes: bytes });
  }

  const preferred = ["location", "file", "gem", "class"]
    .map((key) => sections.get(key))
    .find((rows) => rows !== undefined && rows.length > 0);
  const rows = [...(preferred ?? [])].sort((a, b) => b.sizeBytes - a.sizeBytes);

  const peakBytes =
    headerTotal ?? rows.reduce((sum, row) => sum + row.sizeBytes, 0);
  if (headerTotal === undefined && rows.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse memory_profiler report",
      [
        "Run `memory_profiler <script.rb>` and check the report format.",
        "Ensure the script allocates memory during the run.",
      ],
    );
  }

  return {
    tool: "ruby-memory-profiler",
    peakBytes,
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
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: RubyProfilerOptions = {}) {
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

  /** Check rbspy attach availability including ptrace permissions */
  async detect(): Promise<{ available: boolean; reason?: string; suggestions: string[] }> {
    return checkRbSpyAttach(this.toolOptions());
  }

  /** CPU profile: rbspy attach, or stackprof when configured with a command */
  async cpu(
    target: PerfTarget,
    options: { durationMs?: number; outputFile?: string; command?: string[] } = {},
  ): Promise<CpuProfile> {
    ensureRubyTarget(target);
    if (
      this.config.rubySampler === "stackprof" &&
      options.command !== undefined &&
      options.command.length > 0
    ) {
      return this.stackprof(options.command, {
        mode: "cpu",
        ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      });
    }
    const { file } = await runRbSpyRecord(target.pid, {
      ...this.toolOptions(),
      durationMs: options.durationMs ?? 8000,
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
    });
    const content = await readArtifactText(this.runner, file);
    if (options.outputFile === undefined && this.config.keepArtifacts !== true) {
      await removeArtifact(this.runner, file);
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
      ...(this.runner === undefined ? {} : { runner: this.runner }),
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
    const content = await readArtifactText(this.runner, file);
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
    const content = await readArtifactText(this.runner, file);
    const profile = parseCachegrindFile(content, { timeUnit: "us" });
    return { ...profile, tool: "ruby-prof" };
  }

  /** Call profile through the ruby-prof callgrind printer */
  async callgrind(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<CallProfile> {
    const { file } = await runRubyProf(command, {
      ...this.toolOptions(),
      printer: "callgrind",
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    const content = await readArtifactText(this.runner, file);
    const profile = parseCachegrindFile(content, { timeUnit: "us" });
    return { ...profile, tool: "ruby-prof" };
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
