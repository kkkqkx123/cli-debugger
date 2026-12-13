/**
 * JvmProfiler — JVM enhanced profiling (JFR + async-profiler)
 *
 * jfr captures flight recordings via jcmd and parses them with jfr print.
 * asyncCpu / wall / alloc / lock wrap async-profiler collapsed output and
 * normalize it to CpuProfile / OffCpuProfile / MemoryProfile / LockProfile.
 * jinfo and nativeMemory expose flag and NMT diagnostics.
 */

import fs from "node:fs/promises";
import type { PerfConfig } from "../../types/config.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { resolveExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { parseFoldedStacks } from "../parsers/native/perf-report.js";
import {
  captureJfr,
  dumpJfrRecording,
  printJfrFile,
  startJfrRecording,
  stopJfrRecording,
} from "../tools/jfr.js";
import { readCollapsedFile, runAsyncProfiler } from "../tools/async-profiler.js";
import { ensureJvmTarget, runJdkTool } from "../tools/jdk.js";
import type {
  BenchmarkResult,
  CpuProfile,
  JfrEventsResult,
  JfrSummary,
  LockProfile,
  MemoryProfile,
  OffCpuProfile,
  PerfTarget,
} from "../types/index.js";

/** Options for JvmProfiler */
export interface JvmProfilerOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for JFR capture */
export interface JfrCaptureOptions {
  durationMs?: number;
  file?: string;
  settings?: string;
  timeout?: number;
  /** JMX credential override (defaults to DEBUGGER_PERF_JMX_* env) */
  jmxUser?: string;
  jmxPassword?: string;
}

/** Options for async-profiler sampling */
export interface AsyncProfilerSampleOptions {
  durationMs?: number;
  outputFile?: string;
  timeout?: number;
}

/** Handle for a continuous JFR streaming session */
export interface JfrStreamHandle {
  cancel(): Promise<void>;
  /** Resolves with every parsed recording when the stream stops */
  wait(): Promise<JfrSummary[]>;
}

/** Options for JFR streaming */
export interface JfrStreamOptions {
  intervalMs?: number;
  settings?: string;
  timeout?: number;
  onSample?: (summary: JfrSummary) => void;
  /** JMX credential override (defaults to DEBUGGER_PERF_JMX_* env) */
  jmxUser?: string;
  jmxPassword?: string;
}

/** JVM enhanced profiling backed by JFR and async-profiler */
export class JvmProfiler {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: JvmProfilerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  private toolOptions(extra?: { timeout?: number }): {
    timeout?: number;
    jdkHome?: string;
    toolPaths?: Record<string, string>;
    runner?: ExternalCommandRunner;
  } {
    return {
      ...(extra?.timeout ?? this.config.timeout === undefined
        ? {}
        : { timeout: extra?.timeout ?? this.config.timeout }),
      ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    };
  }

  /**
   * Capture a JFR recording and parse it. Remote JMX service URLs stream
   * through clone + readStream polls; local targets use jcmd Attach.
   */
  async jfr(target: PerfTarget, options: JfrCaptureOptions = {}): Promise<JfrSummary> {
    if (target.remote === true && target.jmxEndpoint !== undefined) {
      const { isJstatdEndpoint } = await import("../runners/remote.js");
      if (!isJstatdEndpoint(target.jmxEndpoint)) {
        const { captureJfrRemote } = await import("../tools/jfr.js");
        return captureJfrRemote({
          jmxUrl: target.jmxEndpoint,
          ...(options.jmxUser === undefined ? {} : { user: options.jmxUser }),
          ...(options.jmxPassword === undefined ? {} : { password: options.jmxPassword }),
          ...(options.settings === undefined ? {} : { settings: options.settings }),
          durationMs: options.durationMs ?? 15000,
          ...(options.file === undefined ? {} : { file: options.file }),
          ...(options.timeout ?? this.config.timeout === undefined
            ? {}
            : { timeout: options.timeout ?? this.config.timeout }),
          ...(this.config.maxOutputBytes === undefined
            ? {}
            : { maxOutputBytes: this.config.maxOutputBytes }),
          ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
          ...(this.config.toolPaths === undefined
            ? {}
            : { toolPaths: this.config.toolPaths }),
          ...(this.runner === undefined ? {} : { runner: this.runner }),
        });
      }
    }
    ensureJvmTarget(target);
    return captureJfr(target, {
      durationMs: options.durationMs ?? 15000,
      ...(options.file === undefined ? {} : { outputDir: undefined, file: options.file } as Record<string, unknown>),
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
  }

  /** Parse an existing .jfr file */
  async jfrFromFile(file: string): Promise<JfrSummary> {
    return printJfrFile(file, undefined, {
      ...(this.config.timeout === undefined ? {} : { timeout: this.config.timeout }),
      ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
  }

  /** Parse an existing .jfr file into event-level aggregation */
  async jfrEvents(file: string): Promise<JfrEventsResult> {
    const { printJfrEventsFile } = await import("../tools/jfr.js");
    return printJfrEventsFile(file, undefined, {
      ...(this.config.timeout === undefined ? {} : { timeout: this.config.timeout }),
      ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
  }

  /** Run a user JMH command and parse its JSON/CSV result into a BenchmarkResult */
  async jmh(
    command: string[],
    options: { timeout?: number; outputFile?: string } = {},
  ): Promise<BenchmarkResult> {
    if (command.length === 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "jmh requires the benchmark command to run",
        ["Pass the full JMH command, e.g. ['java', '-jar', 'benchmarks.jar', '-wi', '3'].",],
      );
    }
    const { LocalCommandRunner } = await import("../runners/runner.js");
    const { parseJmhResult } = await import("../parsers/jvm/jmh.js");
    const runner = this.runner ?? new LocalCommandRunner();
    const executable = command[0];
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "jmh requires an executable",
        ["Pass a java command or a jmh launcher explicitly."],
      );
    }
    const outputFile = options.outputFile ?? `/tmp/jmh-${Date.now()}.json`;
    const hasResultFlag = command.slice(1).some(
      (arg) => arg === "-rf" || arg.startsWith("--rf") || arg.startsWith("-rf="),
    );
    const args = hasResultFlag ? command.slice(1) : [...command.slice(1), "-rf", "json", "-rff", outputFile];
    const result = await runner.run(executable, args, {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `JMH run failed${detail === "" ? "" : `: ${detail}`}`,
        ["Run the JMH command standalone first; benchmarks can take minutes."],
      );
    }
    let text: string;
    try {
      text = await fs.readFile(outputFile, "utf8");
    } catch {
      // No -rff file: fall back to parsing stdout (tabular/CSV export).
      text = result.stdout;
    }
    return parseJmhResult(text, outputFile);
  }

  /** Start a JFR recording and dump it later (manual lifecycle) */
  async jfrStart(
    target: PerfTarget,
    options: { name?: string; durationSecs?: number } = {},
  ): Promise<string> {
    ensureJvmTarget(target);
    return startJfrRecording(target, {
      ...options,
      ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
  }

  /** Dump a named JFR recording to a file */
  async jfrDump(
    target: PerfTarget,
    recordingName: string,
    options: { file?: string } = {},
  ): Promise<{ file: string; bytes: number }> {
    ensureJvmTarget(target);
    return dumpJfrRecording(target, recordingName, {
      ...options,
      ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
  }

  /**
   * Continuous JFR streaming: starts one recording, then repeatedly dumps
   * and parses it until cancelled. Local targets use jcmd Attach; remote
   * JMX service URLs poll clone + readStream snapshots each interval.
   */
  async jfrStream(target: PerfTarget, options: JfrStreamOptions = {}): Promise<JfrStreamHandle> {
    if (target.remote === true && target.jmxEndpoint !== undefined) {
      const { isJstatdEndpoint } = await import("../runners/remote.js");
      if (!isJstatdEndpoint(target.jmxEndpoint)) {
        return this.jfrStreamRemote(target, options);
      }
    }
    ensureJvmTarget(target);
    const intervalMs = options.intervalMs ?? 5000;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid JFR stream interval: ${String(intervalMs)}`,
        ["Provide a positive intervalMs in milliseconds."],
      );
    }
    const base = {
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    };
    const name = await startJfrRecording(target, base);
    let cancelled = false;
    const summaries: JfrSummary[] = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    void (async (): Promise<void> => {
      while (!cancelled) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        if (cancelled) {
          break;
        }
        try {
          const dumped = await dumpJfrRecording(target, name, base);
          const summary = await printJfrFile(dumped.file, target, base);
          summaries.push(summary);
          options.onSample?.(summary);
        } catch {
          if (cancelled) {
            break;
          }
          // Transient dump failures must not kill the stream; retry next tick.
        }
      }
      try {
        await stopJfrRecording(target, name, base);
      } catch {
        // The recording may already be gone when the JVM exits.
      }
      resolveDone();
    })();
    return {
      cancel: async (): Promise<void> => {
        cancelled = true;
        await done;
      },
      wait: async (): Promise<JfrSummary[]> => {
        await done;
        return summaries;
      },
    };
  }

  /** Remote JFR streaming through clone + readStream polls */
  private async jfrStreamRemote(
    target: PerfTarget,
    options: JfrStreamOptions,
  ): Promise<JfrStreamHandle> {
    const intervalMs = options.intervalMs ?? 5000;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid JFR stream interval: ${String(intervalMs)}`,
        ["Provide a positive intervalMs in milliseconds."],
      );
    }
    const { supportsJfrStreaming } = await import("../runners/remote.js");
    if (!supportsJfrStreaming(target)) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        "Remote JFR streaming needs a direct JMX service URL",
        ["Use service:jmx:rmi:///jndi/rmi://host:port/jmxrmi."],
      );
    }
    const remoteBase = {
      url: target.jmxEndpoint ?? "",
      ...(options.jmxUser === undefined ? {} : { user: options.jmxUser }),
      ...(options.jmxPassword === undefined ? {} : { password: options.jmxPassword }),
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(options.timeout ?? this.config.timeout === undefined
        ? {}
        : { timeout: options.timeout ?? this.config.timeout }),
      ...(this.config.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: this.config.maxOutputBytes }),
      ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    };
    const { dumpRemoteRecording, startRemoteRecording, stopRemoteRecording } =
      await import("../jmx/flight-recorder.js");
    const { printJfrFile } = await import("../tools/jfr.js");
    const recordingId = await startRemoteRecording(remoteBase);
    let cancelled = false;
    const summaries: JfrSummary[] = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    void (async (): Promise<void> => {
      while (!cancelled) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        if (cancelled) {
          break;
        }
        try {
          const dumped = await dumpRemoteRecording(remoteBase, recordingId);
          const summary = await printJfrFile(dumped.file, undefined, {
            ...(options.timeout ?? this.config.timeout === undefined
              ? {}
              : { timeout: options.timeout ?? this.config.timeout }),
            ...(this.config.maxOutputBytes === undefined
              ? {}
              : { maxOutputBytes: this.config.maxOutputBytes }),
            ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
            ...(this.config.toolPaths === undefined
              ? {}
              : { toolPaths: this.config.toolPaths }),
          });
          summaries.push(summary);
          options.onSample?.(summary);
        } catch {
          if (cancelled) {
            break;
          }
          // Transient dump failures must not kill the stream; retry next tick.
        }
      }
      await stopRemoteRecording(remoteBase, recordingId);
      resolveDone();
    })();
    return {
      cancel: async (): Promise<void> => {
        cancelled = true;
        await done;
      },
      wait: async (): Promise<JfrSummary[]> => {
        await done;
        return summaries;
      },
    };
  }

  /** async-profiler CPU sampling normalized to CpuProfile */
  async asyncCpu(
    target: PerfTarget,
    options: AsyncProfilerSampleOptions & { event?: "cpu" | "wall" | "alloc" | "lock" } = {},
  ): Promise<CpuProfile> {
    const durationMs = options.durationMs ?? 5000;
    const { file } = await runAsyncProfiler(target, options.event ?? "cpu", {
      durationMs,
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(this.config.timeout === undefined ? {} : { timeout: this.config.timeout }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const lines = await readCollapsedFile(file, this.runner);
    return parseFoldedStacks(lines.join("\n"), {
      durationMs,
      tool: "async-profiler",
    });
  }

  /** async-profiler wall-clock sampling normalized to OffCpuProfile */
  async wall(target: PerfTarget, options: AsyncProfilerSampleOptions = {}): Promise<OffCpuProfile> {
    const durationMs = options.durationMs ?? 5000;
    const { file } = await runAsyncProfiler(target, "wall", {
      durationMs,
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(this.config.timeout === undefined ? {} : { timeout: this.config.timeout }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const lines = await readCollapsedFile(file, this.runner);
    const { parsePerfOffCpu } = await import("../parsers/native/perf-offcpu.js");
    return parsePerfOffCpu(lines.join("\n"), { durationMs, tool: "async-profiler" });
  }

  /** async-profiler allocation sampling normalized to MemoryProfile */
  async alloc(target: PerfTarget, options: AsyncProfilerSampleOptions = {}): Promise<MemoryProfile> {
    const durationMs = options.durationMs ?? 5000;
    const { file } = await runAsyncProfiler(target, "alloc", {
      durationMs,
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(this.config.timeout === undefined ? {} : { timeout: this.config.timeout }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const lines = await readCollapsedFile(file, this.runner);
    const counts = new Map<string, number>();
    for (const line of lines) {
      const match = /^(\S(?:.*\S)?)\s+(\d+)\s*$/.exec(line);
      if (match !== null && match[1]?.includes(";")) {
        const samples = Number.parseInt(match[2] ?? "0", 10);
        if (!Number.isNaN(samples)) {
          const top = match[1].split(";").pop() ?? match[1];
          counts.set(top, (counts.get(top) ?? 0) + samples);
        }
      }
    }
    const totalSamples = [...counts.values()].reduce((sum, value) => sum + value, 0);
    if (totalSamples === 0) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "async-profiler alloc produced no allocation samples",
        ["Retry sampling on an allocating workload with a longer duration."],
      );
    }
    // Collapsed alloc output carries sample counts, not byte sizes.
    // sizeBytes mirrors the sample count so callers never mistake it for bytes.
    return {
      tool: "async-profiler",
      peakBytes: totalSamples,
      topAllocs: [...counts.entries()]
        .map(([location, count]) => ({ location, sizeBytes: count, count }))
        .sort((a, b) => b.sizeBytes - a.sizeBytes)
        .slice(0, 20),
      timeline: [],
    };
  }

  /** async-profiler lock sampling normalized to LockProfile */
  async lock(target: PerfTarget, options: AsyncProfilerSampleOptions = {}): Promise<LockProfile> {
    const durationMs = options.durationMs ?? 5000;
    const { file } = await runAsyncProfiler(target, "lock", {
      durationMs,
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(this.config.timeout === undefined ? {} : { timeout: this.config.timeout }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const lines = await readCollapsedFile(file, this.runner);
    const counts = new Map<string, number>();
    for (const line of lines) {
      const match = /^(\S(?:.*\S)?)\s+(\d+)\s*$/.exec(line);
      if (match !== null && match[1]?.includes(";")) {
        const samples = Number.parseInt(match[2] ?? "0", 10);
        if (!Number.isNaN(samples)) {
          counts.set(match[1], (counts.get(match[1]) ?? 0) + samples);
        }
      }
    }
    void durationMs;
    return {
      tool: "async-profiler",
      durationMs,
      contentions: [...counts.entries()]
        .map(([lock, totalWaitMs]) => ({ lock, waiters: 1, totalWaitMs }))
        .sort((a, b) => b.totalWaitMs - a.totalWaitMs)
        .slice(0, 20),
      deadlocks: [],
    };
  }

  /** jinfo flag listing for a JVM target */
  async jinfo(target: PerfTarget): Promise<{
    flags: Array<{ name: string; value: string; manageable: boolean }>;
  }> {
    ensureJvmTarget(target);
    const result = await runJdkTool("jinfo", target, ["-flags", String(target.pid)], {
      ...this.toolOptions({}),
    });
    const flags: Array<{ name: string; value: string; manageable: boolean }> = [];
    for (const token of result.stdout.split(/\s+/)) {
      const match = /^(-XX:)([+-])?([^=\s]+)(?:=(.+))?$/.exec(token.trim());
      if (match === null) {
        continue;
      }
      const name = match[3] ?? "";
      if (name === "") {
        continue;
      }
      flags.push({
        name,
        value: match[4] ?? (match[2] === "+" ? "true" : match[2] === "-" ? "false" : ""),
        manageable: false,
      });
    }
    return { flags };
  }

  /** jattach bridge for container targets (threaddump / heapdump / jcmd passthrough) */
  async jattach(
    target: PerfTarget,
    options: { command?: string; args?: string[]; timeout?: number } = {},
  ): Promise<string> {
    const { runJattach } = await import("../tools/jdk.js");
    const result = await runJattach(target.pid, options.command ?? "threaddump", options.args ?? [], {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
              ...(this.config.toolPaths === undefined
                ? {}
                : { toolPaths: this.config.toolPaths }),
              ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    return `${result.stdout}\n${result.stderr}`.trim();
  }

  /** jhsdb post-mortem analysis on a core file (best effort wrapper) */
  async jhsdb(
    options: { core: string; command?: string[]; timeout?: number },
  ): Promise<string> {
    const executable = resolveExecutable("jhsdb", {
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'jhsdb' was not found",
        ["Install a JDK and ensure jhsdb is on PATH.", "Capture a core with gcore first."],
      );
    }
    const { LocalCommandRunner } = await import("../runners/runner.js");
    const runner = this.runner ?? new LocalCommandRunner();
    const result = await runner.run(
      executable,
      ["jmap", "--core", options.core, ...(options.command ?? [])],
      {
        timeout: options.timeout ?? this.config.timeout ?? 120000,
        rawArgs: true,
      },
    );
    if (result.exitCode !== 0) {
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `jhsdb failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
        ["Verify the core file matches the JDK version."],
      );
    }
    return result.stdout;
  }

  /** jcmd VM.native_memory summary categories */
  async nativeMemory(target: PerfTarget): Promise<{
    categories: Array<{ name: string; bytes: number; reservedBytes: number }>;
  }> {
    ensureJvmTarget(target);
    const result = await runJdkTool(
      "jcmd",
      target,
      [String(target.pid), "VM.native_memory", "summary"],
      { ...this.toolOptions({}) },
    );
    const summary = `${result.stdout}\n${result.stderr}`;
    if (/Native memory tracking is not enabled/i.test(summary)) {
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `Native memory tracking is not enabled for PID ${target.pid}`,
        [
          "Start the JVM with -XX:NativeMemoryTracking=summary (or =detail) and retry.",
          "NMT cannot be enabled on a running JVM; restart the target with the flag.",
        ],
      );
    }
    const categories: Array<{ name: string; bytes: number; reservedBytes: number }> = [];
    for (const line of result.stdout.split("\n")) {
      const match =
        /^-\s+(.+?)\s+\(reserved=([\d.]+)\s*([KMG]?B),\s*committed=([\d.]+)\s*([KMG]?B)\)/i.exec(
          line.trim(),
        );
      if (match === null) {
        continue;
      }
      const name = (match[1] ?? "").trim();
      if (name === "") {
        continue;
      }
      const reservedValue = Number.parseFloat(match[2] ?? "0");
      const reservedUnit = (match[3] ?? "B").toUpperCase();
      const committedValue = Number.parseFloat(match[4] ?? "0");
      const committedUnit = (match[5] ?? "B").toUpperCase();
      const reservedMultiplier = reservedUnit === "KB" ? 1024 : reservedUnit === "MB" ? 1024 * 1024 : reservedUnit === "GB" ? 1024 * 1024 * 1024 : 1;
      const committedMultiplier = committedUnit === "KB" ? 1024 : committedUnit === "MB" ? 1024 * 1024 : committedUnit === "GB" ? 1024 * 1024 * 1024 : 1;
      categories.push({
        name,
        bytes: committedValue * committedMultiplier,
        reservedBytes: reservedValue * reservedMultiplier,
      });
    }
    if (categories.length === 0) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        `Could not parse native memory summary for PID ${target.pid}`,
        ["Verify that 'jcmd <pid> VM.native_memory summary' prints category lines for this JDK."],
      );
    }
    void fs;
    return { categories };
  }
}
