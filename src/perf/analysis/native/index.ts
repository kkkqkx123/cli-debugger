/**
 * NativeProfiler — native enhanced analysis
 *
 * Wraps cachegrind (cache/branch), helgrind/drd (races and lock order),
 * perf off-CPU (waiting stacks) and symbol-quality checks for sampled
 * profiles without debug info. The optional symbolization pipeline is a
 * post-processing stage over already sampled folded stacks: it never
 * resamples, never changes counts, only improves readability.
 */

import fs from "node:fs/promises";
import type { PerfConfig } from "../../../types/config.js";
import { PerfError, PerfErrorCode } from "../../errors.js";
import { readArtifactText, removeArtifact } from "../../artifacts.js";
import { resolveExecutable } from "../../runners/executable.js";
import { parseCachegrind } from "../../parsers/native/cachegrind.js";
import { parseCallgrind } from "../../parsers/native/callgrind.js";
import { parseHelgrind } from "../../parsers/native/helgrind.js";
import { parsePerfOffCpu } from "../../parsers/native/perf-offcpu.js";
import { parsePerfSchedReport } from "../../parsers/native/perf-sched.js";
import { parseNativeStackDump } from "../../parsers/native/stack-dump.js";
import { runCachegrind, runCallgrind, runHelgrind } from "../../tools/valgrind.js";
import {
  ensurePerfAvailable,
  runPerfRecord,
  runPerfReport,
} from "../../tools/perf.js";
import { parsePerfReport } from "../../parsers/native/perf-report.js";
import type {
  CallProfile,
  CpuProfile,
  LockProfile,
  OffCpuProfile,
  PerfTarget,
  SchedulerAnalysis,
  SymbolQuality,
  SymbolizationSummary,
  ThreadDump,
} from "../../types/index.js";
import type { ExternalCommandRunner } from "../../runners/runner.js";
import {
  ADDRESS_PATTERN,
  countJitFrames,
  extractAddressesFromProfile,
  isUnknownSymbol,
  unknownRatioOfProfile,
  validateBinaryPath,
} from "./symbols.js";
export * from "./symbols.js";

/** Options for NativeProfiler */
export interface NativeProfilerOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for the one-shot symbolization pipeline */
export interface SymbolizePipelineOptions {
  /** Explicit binary override; otherwise resolved from the target process */
  binary?: string;
  /** debuginfod server URL; falls back to config and environment */
  debuginfodUrl?: string;
  /** Independent timeout for symbolizer invocations */
  timeout?: number;
  /** Runner override (daemon / SSH targets run on the target host) */
  runner?: ExternalCommandRunner;
  /** Maximum unique addresses per symbolizer invocation batch */
  maxBatchSize?: number;
}

/** Result of the symbolization pipeline */
export interface SymbolizedProfile {
  profile: CpuProfile;
  symbolization: SymbolizationSummary;
}

/** Native enhanced analysis backed by valgrind and perf */
export class NativeProfiler {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;
  private cachedSymbolizerName: string | undefined;

  constructor(options: NativeProfilerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  private timeoutFor(explicit?: number): number {
    return explicit ?? this.config.timeout ?? 120000;
  }

  private requireConsent(tool: string): void {
    if (this.config.allowDestructive !== true) {
      throw new PerfError(
        PerfErrorCode.PermissionDenied,
        `${tool} has high overhead and requires explicit consent`,
        [
          "Re-run with --allow-destructive and --yes.",
          "Use low-overhead sampling (perf stat, language profilers) for production.",
        ],
      );
    }
  }

  private toolPaths(): Record<string, string> | undefined {
    return this.config.toolPaths;
  }

  private runnerFor(
    explicit?: ExternalCommandRunner,
  ): ExternalCommandRunner | undefined {
    return explicit ?? this.runner;
  }

  /** Cache and branch-prediction analysis via cachegrind */
  async cachegrind(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<CallProfile & { cacheMissRate: number }> {
    const { file } = await runCachegrind(command, {
      timeout: this.timeoutFor(options.timeout),
      ...(options.outputFile === undefined
        ? {}
        : { outputFile: options.outputFile }),
      ...(this.toolPaths() === undefined
        ? {}
        : { toolPaths: this.toolPaths() }),
    });
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const annotate =
      resolveExecutable("cg_annotate", {
        ...(this.toolPaths() === undefined
          ? {}
          : { toolPaths: this.toolPaths() }),
        ...(this.runner === undefined ? {} : { runner: this.runner }),
      }) ?? "cg_annotate";
    const runner = this.runner ?? new LocalCommandRunner();
    const result = await runner.run(annotate, [file], {
      timeout: this.timeoutFor(options.timeout),
      rawArgs: true,
    });
    return parseCachegrind(`${result.stdout}\n${result.stderr}`);
  }

  /** Function-level call profile via valgrind callgrind */
  async callgrind(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<CallProfile> {
    const { file } = await runCallgrind(command, {
      timeout: this.timeoutFor(options.timeout),
      ...(options.outputFile === undefined ? {} : { outputFile: options.outputFile }),
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    const annotate =
      resolveExecutable("callgrind_annotate", {
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
        ...(this.runner === undefined ? {} : { runner: this.runner }),
      }) ?? "callgrind_annotate";
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.runner ?? new LocalCommandRunner();
    const result = await runner.run(annotate, ["--auto=yes", file], {
      timeout: this.timeoutFor(options.timeout),
      rawArgs: true,
    });
    return parseCallgrind(`${result.stdout}\n${result.stderr}`);
  }

  /** Race and lock-order detection via helgrind */
  async helgrind(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<LockProfile> {
    const result = await runHelgrind(command, {
      variant: "helgrind",
      timeout: this.timeoutFor(options.timeout),
      ...(this.toolPaths() === undefined
        ? {}
        : { toolPaths: this.toolPaths() }),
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
      ...(this.toolPaths() === undefined
        ? {}
        : { toolPaths: this.toolPaths() }),
    });
    void options.outputFile;
    return parseHelgrind(`${result.stdout}\n${result.stderr}`, { tool: "drd" });
  }

  /** False-sharing analysis via `perf c2c record` plus textual report */
  async c2c(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<string> {
    const { runPerfC2c, runPerfReport } = await import("../../tools/perf.js");
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runPerfC2c(target.pid, {
      durationMs,
      timeout: this.timeoutFor(options.timeout) + durationMs,
      ...(this.toolPaths() === undefined
        ? {}
        : { toolPaths: this.toolPaths() }),
    });
    try {
      const report = await runPerfReport(dataFile, {
        timeout: this.timeoutFor(options.timeout),
        ...(this.toolPaths() === undefined
          ? {}
          : { toolPaths: this.toolPaths() }),
      });
      await removeArtifact(this.runner, dataFile);
      return `${report.stdout}\n${report.stderr}`.trim();
    } catch (error) {
      await removeArtifact(this.runner, dataFile);
      throw error;
    }
  }

  /** Live stack capture via gdb batch mode (no debug session needed) */
  async gdbStack(
    target: PerfTarget,
    options: { timeout?: number } = {},
  ): Promise<string[]> {
    const { PerfError, PerfErrorCode } = await import("../../errors.js");
    if (!Number.isInteger(target.pid) || target.pid <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid PID for gdb stack capture: '${target.pid}'`,
        ["Pass the numeric PID of a running process."],
      );
    }
    const gdb = resolveExecutable("gdb", {
      ...(this.toolPaths() === undefined
        ? {}
        : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (gdb === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'gdb' was not found",
        [
          "Install gdb to capture stacks without a debug session.",
          "Use eu-stack or pstack as alternatives.",
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const result = await new LocalCommandRunner().run(
      gdb,
      ["-p", String(target.pid), "-batch", "-ex", "thread apply all bt"],
      { timeout: this.timeoutFor(options.timeout), rawArgs: true },
    );
    const combined = `${result.stdout}\n${result.stderr}`;
    if (
      /operation not permitted|ptrace|yama|cap_sys_ptrace|cannot attach|can't attach|not allowed to (trace|attach)/i.test(
        combined,
      )
    ) {
      throw new PerfError(
        PerfErrorCode.PermissionDenied,
        `gdb cannot attach to PID ${target.pid}: ptrace is restricted`,
        [
          "Attach as an ancestor of the target or with CAP_SYS_PTRACE.",
          "Ask an administrator to lower kernel.yama.ptrace_scope.",
          "Use lldb launch mode so the target starts as a traced child.",
        ],
      );
    }
    if (/no such process|not exist|invalid pid|couldn't find|no thread|no stack/i.test(combined)) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `gdb found no live process for PID ${target.pid}`,
        ["Verify the PID is still running and visible to the current user."],
      );
    }
    if (result.exitCode !== 0) {
      const detail = combined.trim().split("\n").slice(-3).join(" ");
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `gdb stack capture failed for PID ${target.pid}${detail === "" ? "" : `: ${detail}`}`,
        ["Verify gdb can attach to the target process."],
      );
    }
    return combined
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("#") || line.startsWith("Thread"));
  }

  /** Symbolize addresses with addr2line against a binary with debug info */
  async symbolize(
    addresses: string[],
    options: {
      binary?: string;
      timeout?: number;
      runner?: ExternalCommandRunner;
    } = {},
  ): Promise<Array<{ address: string; location: string }>> {
    if (addresses.length === 0) {
      return [];
    }
    const { PerfError, PerfErrorCode } = await import("../../errors.js");
    for (const address of addresses) {
      if (!ADDRESS_PATTERN.test(address)) {
        throw new PerfError(
          PerfErrorCode.InvalidInput,
          `Invalid symbol address: '${address}'`,
          [
            "Addresses must look like 0x7f3a1b2c.",
            "Only hex addresses are symbolized; other frames stay unresolved.",
          ],
        );
      }
    }
    if (options.binary !== undefined) {
      try {
        validateBinaryPath(options.binary);
      } catch {
        throw new PerfError(
          PerfErrorCode.InvalidInput,
          `Invalid binary path: '${options.binary}'`,
          ["Pass an absolute binary path without shell characters."],
        );
      }
    }
    const addr2line = resolveExecutable("addr2line", {
      ...(this.toolPaths() === undefined
        ? {}
        : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (addr2line === undefined || options.binary === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Symbolization needs addr2line and an unstripped binary",
        [
          "Rebuild with -g or use debuginfod for system libraries.",
          "Pass binary explicitly.",
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const active: ExternalCommandRunner =
      this.runnerFor(options.runner) ?? new LocalCommandRunner();
    const result = await active.run(
      addr2line,
      ["-e", options.binary, "-f", "-C", ...addresses],
      { timeout: this.timeoutFor(options.timeout), rawArgs: true },
    );
    const lines = result.stdout.split("\n").map((line) => line.trim());
    return addresses.map((address, index) => ({
      address,
      location: `${lines[index * 2] ?? "??"} ${lines[index * 2 + 1] ?? "??:0"}`,
    }));
  }

  /** Locate candidate binaries from the target process mapping */
  async resolveCandidateBinaries(
    target: PerfTarget,
    explicitBinary?: string,
  ): Promise<string[]> {
    if (explicitBinary !== undefined && explicitBinary.trim() !== "") {
      const { PerfError, PerfErrorCode } = await import("../../errors.js");
      try {
        validateBinaryPath(explicitBinary);
      } catch {
        throw new PerfError(
          PerfErrorCode.InvalidInput,
          `Invalid binary path: '${explicitBinary}'`,
          ["Pass an absolute binary path without shell characters."],
        );
      }
      return [explicitBinary];
    }
    if (target.remote === true || target.pid <= 0) {
      return [];
    }
    if (process.platform !== "linux") {
      return [];
    }
    const candidates: string[] = [];
    try {
      const { linuxProcReader } = await import("../../tools/proc.js");
      const exe = await linuxProcReader.exe(target.pid);
      if (exe !== undefined && exe !== null && exe !== "") {
        candidates.push(exe);
      }
    } catch {
      // Best effort: missing /proc entries mean no local candidates.
    }
    try {
      const maps = await readArtifactText(this.runner, `/proc/${target.pid}/maps`);
      const seen = new Set<string>(candidates);
      for (const line of maps.split("\n")) {
        const match = /^\S+ \S+ \S+ \S+ \S+\s+(.+)$/.exec(line.trim());
        const mapped = match?.[1]?.trim();
        if (mapped === undefined || mapped === "" || mapped.startsWith("[")) {
          continue;
        }
        if (mapped.startsWith("(") || mapped.includes(" (deleted)")) {
          continue;
        }
        if (seen.has(mapped)) {
          continue;
        }
        seen.add(mapped);
        candidates.push(mapped);
        if (candidates.length >= 16) {
          break;
        }
      }
    } catch {
      // Missing maps fall back to the exe path alone.
    }
    return candidates;
  }

  /** Locate a local symbolizer (addr2line family) without hard-coded paths */
  async resolveSymbolizerTool(): Promise<
    { name: string; path: string } | undefined
  > {
    const toolPaths =
      this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() };
    const resolveSymbolizer = (name: string): string | undefined =>
      resolveExecutable(name, {
        ...toolPaths,
        ...(this.runner === undefined ? {} : { runner: this.runner }),
      });
    if (this.cachedSymbolizerName !== undefined) {
      const cached = resolveSymbolizer(this.cachedSymbolizerName);
      if (cached !== undefined) {
        return { name: this.cachedSymbolizerName, path: cached };
      }
      this.cachedSymbolizerName = undefined;
    }
    for (const name of ["addr2line", "llvm-symbolizer", "eu-addr2line"]) {
      const resolved = resolveSymbolizer(name);
      if (resolved !== undefined) {
        this.cachedSymbolizerName = name;
        return { name, path: resolved };
      }
    }
    return undefined;
  }

  /** Resolve the debuginfod URL from explicit options, config or environment */
  resolveDebuginfodUrl(explicit?: string): string | undefined {
    const fromExplicit = explicit?.trim();
    if (fromExplicit !== undefined && fromExplicit !== "") {
      return fromExplicit;
    }
    const fromConfig = this.config.debuginfodUrl?.trim();
    if (fromConfig !== undefined && fromConfig !== "") {
      return fromConfig;
    }
    const fromPerfEnv = process.env["DEBUGGER_PERF_DEBUGINFOD_URL"]?.trim();
    if (fromPerfEnv !== undefined && fromPerfEnv !== "") {
      return fromPerfEnv;
    }
    const fromUpstream = process.env["DEBUGINFOD_URLS"]?.trim();
    if (fromUpstream !== undefined && fromUpstream !== "") {
      return fromUpstream;
    }
    return undefined;
  }

  /**
   * Post-process a sampled profile with the optional symbolization pipeline.
   *
   * Never throws for missing tools or binaries: failures degrade to a
   * summary with suggestions while the original profile is preserved.
   * Counts and hotspot ordering are unchanged; only frame readability
   * improves.
   */
  async symbolizeProfile(
    profile: CpuProfile,
    target?: PerfTarget,
    options: SymbolizePipelineOptions = {},
  ): Promise<SymbolizedProfile> {
    const unknownBefore = unknownRatioOfProfile(profile);
    const addresses = extractAddressesFromProfile(profile);
    const jitFrames = countJitFrames(profile.foldedStacks);
    const base = (
      resolvedCount: number,
      unresolvedCount: number,
      sourcesUsed: string[],
      missingBinaries: string[],
      suggestions: string[],
      degradations: string[],
      finished: CpuProfile,
    ): SymbolizedProfile => ({
      profile: finished,
      symbolization: {
        enabled: true,
        unknownBefore,
        unknownAfter: unknownRatioOfProfile(finished),
        improvement: unknownBefore - unknownRatioOfProfile(finished),
        resolvedCount,
        unresolvedCount,
        totalAddresses: addresses.length,
        sourcesUsed,
        missingBinaries,
        suggestions,
        degradations,
        jitFrames,
      },
    });

    if (addresses.length === 0) {
      const suggestions: string[] = [];
      if (unknownBefore > 0.3) {
        suggestions.push(
          "Rebuild with -g -fno-omit-frame-pointer for symbolized native stacks.",
        );
      }
      if (jitFrames > 0) {
        suggestions.push(
          "JIT frames cannot be resolved with addr2line; keep frame pointers for those stacks.",
        );
      }
      return base(0, 0, [], [], suggestions, [], profile);
    }

    const { PerfError, PerfErrorCode } = await import("../../errors.js");
    let candidates: string[] = [];
    try {
      candidates = await this.resolveCandidateBinaries(
        target ?? { pid: 0, runtime: "unknown", source: "pid" },
        options.binary,
      );
    } catch (error) {
      if (
        error instanceof PerfError &&
        error.code === PerfErrorCode.InvalidInput
      ) {
        throw error;
      }
    }
    const missingBinaries: string[] = [];
    const degradations: string[] = [];
    const suggestions: string[] = [];
    const sourcesUsed: string[] = [];

    if (candidates.length === 0) {
      if (options.binary !== undefined) {
        missingBinaries.push(options.binary);
      }
      if (
        target?.remote === true &&
        this.runnerFor(options.runner) === undefined
      ) {
        degradations.push(
          "Remote symbolization needs a daemon or SSH runner; no binary was resolved on the target host.",
        );
        suggestions.push(
          "Run symbolization through the daemon on the target host so binaries stay in place.",
        );
      } else {
        degradations.push(
          "No candidate binary found from the target process mapping.",
        );
      }
      suggestions.push(
        "Pass --binary with the exact unstripped executable for the sampled process.",
      );
      suggestions.push(
        "Rebuild with -g or configure debuginfod for system-library frames.",
      );
      if (jitFrames > 0) {
        suggestions.push(
          "JIT frames cannot be resolved with addr2line; keep frame pointers for those stacks.",
        );
      }
      return base(
        0,
        addresses.length,
        [],
        missingBinaries,
        suggestions,
        degradations,
        profile,
      );
    }

    // Filter explicit or discovered candidates to readable files for local
    // targets only. Remote targets resolve on the target host, so local
    // existence checks must not discard them or pull binaries back.
    const isRemote =
      target?.remote === true || this.runnerFor(options.runner) !== undefined;
    let usable: string[] = candidates;
    if (!isRemote && process.platform === "linux") {
      usable = [];
      for (const candidate of candidates) {
        try {
          await fs.access(candidate);
          usable.push(candidate);
        } catch {
          missingBinaries.push(candidate);
        }
      }
      if (usable.length === 0) {
        degradations.push(
          "Candidate binaries are missing or stripped on this host.",
        );
        suggestions.push(
          "Pass --binary with the exact unstripped executable for the sampled process.",
        );
        suggestions.push(
          "Rebuild with -g or configure debuginfod for system-library frames.",
        );
        if (jitFrames > 0) {
          suggestions.push(
            "JIT frames cannot be resolved with addr2line; keep frame pointers for those stacks.",
          );
        }
        return base(
          0,
          addresses.length,
          [],
          missingBinaries,
          suggestions,
          degradations,
          profile,
        );
      }
    }

    const symbolizer = await this.resolveSymbolizerTool();
    if (symbolizer === undefined) {
      degradations.push(
        "No local symbolizer (addr2line, llvm-symbolizer, eu-addr2line) was found.",
      );
      suggestions.push(
        "Install binutils (addr2line) or llvm-symbolizer for local symbolization.",
      );
      suggestions.push(
        "Rebuild with -g or configure debuginfod for system-library frames.",
      );
      return base(
        0,
        addresses.length,
        [],
        missingBinaries,
        suggestions,
        degradations,
        profile,
      );
    }

    const timeout = this.timeoutFor(options.timeout);
    const batchSize = Math.max(1, Math.min(options.maxBatchSize ?? 200, 500));
    const unresolved = new Set<string>(addresses);
    const resolved = new Map<string, string>();
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner: ExternalCommandRunner =
      this.runnerFor(options.runner) ?? new LocalCommandRunner();
    const debuginfodUrl = this.resolveDebuginfodUrl(options.debuginfodUrl);

    for (const binary of usable.slice(0, 4)) {
      if (unresolved.size === 0) {
        break;
      }
      const pending = [...unresolved];
      for (let start = 0; start < pending.length; start += batchSize) {
        if (unresolved.size === 0) {
          break;
        }
        const batch = pending
          .slice(start, start + batchSize)
          .filter((address) => unresolved.has(address));
        if (batch.length === 0) {
          continue;
        }
        try {
          const result = await runner.run(
            symbolizer.path,
            ["-e", binary, "-f", "-C", ...batch],
            {
              timeout,
              rawArgs: true,
              ...(debuginfodUrl === undefined || isRemote
                ? {}
                : { env: { DEBUGINFOD_URLS: debuginfodUrl } }),
            },
          );
          if (result.exitCode !== 0) {
            degradations.push(
              `Symbolizer '${symbolizer.name}' exited with code ${result.exitCode} for ${binary}.`,
            );
            continue;
          }
          const lines = result.stdout.split("\n");
          batch.forEach((address, index) => {
            const func = (lines[index * 2] ?? "??").trim();
            const file = (lines[index * 2 + 1] ?? "??:0").trim();
            if (
              func === "" ||
              func === "??" ||
              file === "" ||
              file === "??:0" ||
              file === "??:?"
            ) {
              return;
            }
            const cleanFunc = func.replace(/;/g, ":").trim();
            const location =
              file === "??:0" || file === "??:?"
                ? cleanFunc
                : `${cleanFunc} (${file})`;
            resolved.set(address, location);
            unresolved.delete(address);
          });
          if (!sourcesUsed.includes(`local:${symbolizer.name}`)) {
            sourcesUsed.push(`local:${symbolizer.name}`);
          }
        } catch (error) {
          degradations.push(
            error instanceof Error
              ? `Symbolizer call failed for ${binary}: ${error.message}`
              : `Symbolizer call failed for ${binary}.`,
          );
        }
      }
    }

    // Second pass with debuginfod for remaining system-library frames. The
    // same addr2line binary is reused with DEBUGINFOD_URLS set; when the
    // runner executes on the target host the lookup still happens there,
    // so no symbol files are transferred back.
    if (unresolved.size > 0 && debuginfodUrl !== undefined && !isRemote) {
      const pending = [...unresolved];
      const binary = usable[0];
      if (binary !== undefined) {
        for (let start = 0; start < pending.length; start += batchSize) {
          const batch = pending
            .slice(start, start + batchSize)
            .filter((address) => unresolved.has(address));
          if (batch.length === 0) {
            continue;
          }
          try {
            const result = await runner.run(
              symbolizer.path,
              ["-e", binary, "-f", "-C", ...batch],
              {
                timeout,
                rawArgs: true,
                env: { DEBUGINFOD_URLS: debuginfodUrl },
              },
            );
            if (result.exitCode !== 0) {
              degradations.push(
                `debuginfod-assisted lookup exited with code ${result.exitCode}.`,
              );
              break;
            }
            const lines = result.stdout.split("\n");
            batch.forEach((address, index) => {
              const func = (lines[index * 2] ?? "??").trim();
              const file = (lines[index * 2 + 1] ?? "??:0").trim();
              if (
                func === "" ||
                func === "??" ||
                file === "" ||
                file === "??:0" ||
                file === "??:?"
              ) {
                return;
              }
              resolved.set(
                address,
                func.replace(/;/g, ":").trim() + ` (${file})`,
              );
              unresolved.delete(address);
            });
            if (!sourcesUsed.includes(`debuginfod:${debuginfodUrl}`)) {
              sourcesUsed.push(`debuginfod:${debuginfodUrl}`);
            }
          } catch (error) {
            degradations.push(
              error instanceof Error
                ? `debuginfod lookup failed: ${error.message}`
                : "debuginfod lookup failed.",
            );
            break;
          }
        }
      }
    } else if (unresolved.size > 0 && debuginfodUrl !== undefined && isRemote) {
      if (!sourcesUsed.includes(`debuginfod:${debuginfodUrl}`)) {
        sourcesUsed.push(`debuginfod:${debuginfodUrl}`);
      }
    }

    if (unresolved.size > 0) {
      if (debuginfodUrl === undefined) {
        suggestions.push(
          "Configure plugins.perf.debuginfodUrl or DEBUGGER_PERF_DEBUGINFOD_URL for system-library symbols.",
        );
      }
      suggestions.push(
        "Rebuild with -g -fno-omit-frame-pointer for fully symbolized native stacks.",
      );
      if (jitFrames > 0) {
        suggestions.push(
          "JIT frames cannot be resolved with addr2line; keep frame pointers for those stacks.",
        );
      }
      const missing = [...unresolved].slice(0, 3).join(", ");
      degradations.push(
        `Unresolved addresses remain: ${missing}${unresolved.size > 3 ? ` (+${unresolved.size - 3} more)` : ""}.`,
      );
    }
    if (missingBinaries.length > 0 && unresolved.size > 0) {
      suggestions.push(
        "Pass --binary with the exact unstripped executable for the sampled process.",
      );
    }

    // Backfill: replace resolved addresses in folded stacks and hotspot
    // symbols. Counts, ordering and percentages are preserved; unresolved
    // frames keep their original text with an explicit marker.
    //
    // Single-pass replacement: one alternation pattern per address class
    // keeps backfill linear in the profile text instead of linear in
    // addresses times text. Longer addresses win over their own prefixes.
    const alternationOf = (values: Iterable<string>): RegExp | undefined => {
      const sorted = [...values].sort((a, b) => b.length - a.length);
      if (sorted.length === 0) {
        return undefined;
      }
      const escaped = sorted.map((value) =>
        value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      );
      return new RegExp(escaped.join("|"), "g");
    };
    const resolvedPattern = alternationOf(resolved.keys());
    const unresolvedPattern = alternationOf(unresolved);
    const replaceAddresses = (text: string): string => {
      const replaced =
        resolvedPattern === undefined
          ? text
          : text.replace(
              resolvedPattern,
              (match) => resolved.get(match) ?? match,
            );
      const marked =
        unresolvedPattern === undefined
          ? replaced
          : replaced.replace(
              unresolvedPattern,
              (match) => `${match} [unresolved]`,
            );
      // Collapse repeated markers from overlapping hotspot/folded passes.
      return unresolved.size > 0
        ? marked.replace(/(\s*\[unresolved\]){2,}/g, " [unresolved]")
        : marked;
    };
    const foldedStacks = profile.foldedStacks.map((line) => {
      const separator = line.lastIndexOf(" ");
      if (separator === -1) {
        return replaceAddresses(line);
      }
      const stack = line.slice(0, separator);
      const samples = line.slice(separator + 1);
      if (!/^\d+$/.test(samples.trim())) {
        return replaceAddresses(line);
      }
      return `${replaceAddresses(stack)} ${samples.trim()}`;
    });
    const hotSpots = profile.hotSpots.map((entry) => ({
      ...entry,
      symbol: replaceAddresses(entry.symbol),
    }));

    const finished: CpuProfile = {
      ...profile,
      foldedStacks,
      hotSpots,
    };
    return base(
      resolved.size,
      unresolved.size,
      sourcesUsed,
      missingBinaries,
      suggestions,
      degradations,
      finished,
    );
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
      ...(this.toolPaths() === undefined
        ? {}
        : { toolPaths: this.toolPaths() }),
    });
    try {
      const report = await runPerfReport(dataFile, {
        folded: true,
        timeout: this.timeoutFor(options.timeout),
        ...(this.toolPaths() === undefined
          ? {}
          : { toolPaths: this.toolPaths() }),
      });
      const profile = parsePerfOffCpu(`${report.stdout}\n${report.stderr}`, {
        durationMs,
      });
      await removeArtifact(this.runner, dataFile);
      return profile;
    } catch (error) {
      await removeArtifact(this.runner, dataFile);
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
      ...(this.toolPaths() === undefined
        ? {}
        : { toolPaths: this.toolPaths() }),
    });
    try {
      const report = await runPerfReport(dataFile, {
        folded: true,
        timeout: this.timeoutFor(options.timeout),
        ...(this.toolPaths() === undefined
          ? {}
          : { toolPaths: this.toolPaths() }),
      });
      const profile = parsePerfReport(`${report.stdout}\n${report.stderr}`, {
        durationMs,
      });
      const totalSamples = profile.sampleCount;
      const unknownSamples = profile.hotSpots
        .filter((entry) => isUnknownSymbol(entry.symbol))
        .reduce(
          (sum, entry) =>
            sum + Math.round((entry.percentage / 100) * totalSamples),
          0,
        );
      await removeArtifact(this.runner, dataFile);
      return {
        totalSamples,
        unknownSamples,
        unknownRatio: totalSamples === 0 ? 0 : unknownSamples / totalSamples,
        hasDebugInfo: unknownSamples < totalSamples * 0.3,
      };
    } catch (error) {
      await removeArtifact(this.runner, dataFile);
      throw error;
    }
  }

  /** Data-access hotspot profile via `perf mem record/report` */
  async perfMem(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<CpuProfile> {
    const { runPerfMemRecord, runPerfMemReport } = await import("../../tools/perf.js");
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runPerfMemRecord(target.pid, {
      durationMs,
      timeout: this.timeoutFor(options.timeout) + durationMs,
      outputDir: this.config.outputDir,
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    try {
      const report = await runPerfMemReport(dataFile, {
        timeout: this.timeoutFor(options.timeout),
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      });
      const profile = parsePerfReport(`${report.stdout}\n${report.stderr}`, {
        durationMs,
      });
      await removeArtifact(this.runner, dataFile);
      return profile;
    } catch (error) {
      await removeArtifact(this.runner, dataFile);
      throw error;
    }
  }

  /** Scheduler latency analysis via `perf sched record/report` */
  async perfSched(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<SchedulerAnalysis> {
    const { runPerfSchedRecord, runPerfSchedReport } = await import("../../tools/perf.js");
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runPerfSchedRecord(target.pid, {
      durationMs,
      timeout: this.timeoutFor(options.timeout) + durationMs,
      outputDir: this.config.outputDir,
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
    });
    try {
      const report = await runPerfSchedReport(dataFile, {
        timeout: this.timeoutFor(options.timeout),
        ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      });
      const analysis = parsePerfSchedReport(
        `${report.stdout}\n${report.stderr}`,
        { durationMs },
      );
      await removeArtifact(this.runner, dataFile);
      return analysis;
    } catch (error) {
      await removeArtifact(this.runner, dataFile);
      throw error;
    }
  }

  /** Live stack dump via eu-stack (elfutils) */
  async euStack(
    target: PerfTarget,
    options: { timeout?: number } = {},
  ): Promise<ThreadDump> {
    const executable = resolveExecutable("eu-stack", {
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'eu-stack' was not found",
        [
          "Install elfutils (eu-stack) or use pstack / native.gdbstack.",
          'Set plugins.perf.toolPaths["eu-stack"] explicitly.',
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.runner ?? new LocalCommandRunner();
    const result = await runner.run(executable, ["-p", String(target.pid)], {
      timeout: this.timeoutFor(options.timeout),
      rawArgs: true,
    });
    return parseNativeStackDump(`${result.stdout}\n${result.stderr}`, {
      tool: "eu-stack",
    });
  }

  /** Live stack dump via pstack, falling back to gstack */
  async pstack(
    target: PerfTarget,
    options: { timeout?: number } = {},
  ): Promise<ThreadDump> {
    const toolPaths = this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() };
    const runnerOverride = this.runner === undefined ? {} : { runner: this.runner };
    const executable =
      resolveExecutable("pstack", { ...toolPaths, ...runnerOverride }) ??
      resolveExecutable("gstack", { ...toolPaths, ...runnerOverride });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'pstack' (or gstack) was not found",
        [
          "Install pstack or gdb (provides gstack).",
          "eu-stack from elfutils is an alternative.",
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.runner ?? new LocalCommandRunner();
    const result = await runner.run(executable, [String(target.pid)], {
      timeout: this.timeoutFor(options.timeout),
      rawArgs: true,
    });
    return parseNativeStackDump(`${result.stdout}\n${result.stderr}`, {
      tool: "pstack",
    });
  }

  /**
   * gprof flat-profile analysis. Accepts an existing gprof text report
   * or a gmon.out file plus the profiled binary to run gprof against.
   */
  async gprof(
    options: { binary?: string; file?: string; timeout?: number } = {},
  ): Promise<CallProfile> {
    const file = options.file;
    if (file === undefined || file.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "native.gprof requires --file",
        [
          "Pass a gmon.out file together with --binary,",
          "or an existing gprof flat-profile text report.",
        ],
      );
    }
    const { parseGprofFlat } = await import("../../parsers/native/gprof.js");
    const text = await readArtifactText(this.runner, file);
    if (/flat profile|granularity: accumulate/i.test(text)) {
      return parseGprofFlat(text, { file });
    }
    if (options.binary === undefined || options.binary.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "native.gprof needs --binary to run gprof against a gmon.out file",
        ["Pass the binary that produced gmon.out (compiled with -pg)."],
      );
    }
    const gprof = resolveExecutable("gprof", {
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (gprof === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'gprof' was not found",
        ["Install binutils (gprof) or import an existing flat-profile report."],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.runner ?? new LocalCommandRunner();
    const result = await runner.run(gprof, [options.binary, file], {
      timeout: this.timeoutFor(options.timeout),
      rawArgs: true,
    });
    if (result.exitCode !== 0) {
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `gprof failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
        ["Verify the binary and gmon.out were built with -pg."],
      );
    }
    return parseGprofFlat(result.stdout, { file });
  }

  /** Run a bpftrace one-liner against a target (high overhead, consent gated) */
  async bpftrace(
    target: PerfTarget,
    options: { script?: string; timeout?: number } = {},
  ): Promise<{ script: string; output: string }> {
    const script = options.script;
    if (script === undefined || script.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "native.bpftrace requires --script",
        ["Pass a bpftrace one-liner, e.g. 'BEGIN { printf(\"hi\\n\"); exit(); }'."],
      );
    }
    this.requireConsent("bpftrace");
    const executable = resolveExecutable("bpftrace", {
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'bpftrace' was not found",
        [
          "Install bpftrace (needs a BTF-enabled kernel).",
          "Use strace (syscall.summary) for lower-overhead tracing.",
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.runner ?? new LocalCommandRunner();
    const result = await runner.run(
      executable,
      ["-e", script, "-p", String(target.pid)],
      { timeout: this.timeoutFor(options.timeout), rawArgs: true },
    );
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split("\n").slice(0, 3).join(" ");
      const permission = /permission|denied|cap_bpf|cap_perfmon/i.test(result.stderr);
      throw new PerfError(
        permission ? PerfErrorCode.PermissionDenied : PerfErrorCode.CommandFailed,
        `bpftrace failed${detail === "" ? "" : `: ${detail}`}`,
        permission
          ? [
              "Run as root or grant CAP_BPF and CAP_PERFMON.",
              "Verify the kernel supports BTF (CONFIG_DEBUG_INFO_BTF).",
            ]
          : ["Check the program syntax; bpftrace compiles at runtime."],
      );
    }
    return { script, output: result.stdout };
  }

  /** Run a BCC one-shot tool against a target (high overhead, consent gated) */
  async bccTool(
    target: PerfTarget,
    options: { tool?: string; args?: string[]; timeout?: number } = {},
  ): Promise<{ tool: string; output: string }> {
    const tool = options.tool;
    if (tool === undefined || tool.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "native.bcc requires --tool",
        [
          "Pass a BCC tool name, e.g. execsnoop or opensnoop.",
          "Discover installed tools under /usr/share/bcc/tools.",
        ],
      );
    }
    this.requireConsent(`bcc-${tool}`);
    const { resolveBccTool } = await import("../../tools/bcc.js");
    const executable = await resolveBccTool(tool, {
      ...(this.toolPaths() === undefined ? {} : { toolPaths: this.toolPaths() }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        `BCC tool '${tool}' was not found`,
        [
          "Install bcc (bpfcc-tools) and check /usr/share/bcc/tools.",
          "bpftrace (native.bpftrace) is an alternative for custom scripts.",
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.runner ?? new LocalCommandRunner();
    const args = options.args ?? (target.pid > 0 ? [String(target.pid)] : []);
    try {
      const result = await runner.run(executable, args, {
        timeout: this.timeoutFor(options.timeout),
        rawArgs: true,
      });
      return { tool, output: `${result.stdout}\n${result.stderr}`.trim() };
    } catch (error) {
      // BCC tools are Python scripts: execution may fail because the
      // interpreter is missing or the kernel lacks BPF support.
      if (error instanceof PerfError) {
        throw error;
      }
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `BCC tool '${tool}' failed to run: ${(error as Error).message}`,
        ["Check that python3 and bcc are installed on the target host."],
        { cause: error },
      );
    }
  }
}
