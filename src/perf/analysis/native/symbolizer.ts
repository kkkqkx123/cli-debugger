/**
 * NativeProfiler collaborator: SymbolizerOps
 */

import type { NativeContext } from "./context.js";
import type { SymbolizePipelineOptions, SymbolizedProfile } from "./types.js";
import fs from "node:fs/promises";
import { readArtifactText, removeArtifact } from "../../store/artifacts.js";
import { resolveExecutable } from "../../runners/executable.js";
import { runPerfRecord, runPerfReport } from "../../tools/perf.js";
import { parsePerfReport } from "../../parsers/native/perf-report.js";
import type {
  CpuProfile,
  PerfTarget,
  SymbolQuality,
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

export class SymbolizerOps {
  constructor(private readonly ctx: NativeContext) {}
  private cachedSymbolizerName: string | undefined;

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
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
      ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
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
      this.ctx.runnerFor(options.runner) ?? new LocalCommandRunner();
    const result = await active.run(
      addr2line,
      ["-e", options.binary, "-f", "-C", ...addresses],
      { timeout: this.ctx.timeoutFor(options.timeout), rawArgs: true },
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
      const maps = await readArtifactText(
        this.ctx.runner,
        `/proc/${target.pid}/maps`,
      );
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
      this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() };
    const resolveSymbolizer = (name: string): string | undefined =>
      resolveExecutable(name, {
        ...toolPaths,
        ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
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
    const fromConfig = this.ctx.config.debuginfodUrl?.trim();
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
        this.ctx.runnerFor(options.runner) === undefined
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
      target?.remote === true ||
      this.ctx.runnerFor(options.runner) !== undefined;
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

    const timeout = this.ctx.timeoutFor(options.timeout);
    const batchSize = Math.max(1, Math.min(options.maxBatchSize ?? 200, 500));
    const unresolved = new Set<string>(addresses);
    const resolved = new Map<string, string>();
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner: ExternalCommandRunner =
      this.ctx.runnerFor(options.runner) ?? new LocalCommandRunner();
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

  async symbolQuality(
    target: PerfTarget,
    options: { durationMs?: number; timeout?: number } = {},
  ): Promise<SymbolQuality> {
    const durationMs = options.durationMs ?? 3000;
    const { dataFile } = await runPerfRecord(target.pid, {
      durationMs,
      frequency: 99,
      callGraph: true,
      outputDir: this.ctx.config.outputDir ?? ".",
      timeout: this.ctx.timeoutFor(options.timeout) + durationMs,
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
      await removeArtifact(this.ctx.runner, dataFile);
      return {
        totalSamples,
        unknownSamples,
        unknownRatio: totalSamples === 0 ? 0 : unknownSamples / totalSamples,
        hasDebugInfo: unknownSamples < totalSamples * 0.3,
      };
    } catch (error) {
      await removeArtifact(this.ctx.runner, dataFile);
      throw error;
    }
  }

  /** Data-access hotspot profile via `perf mem record/report` */
}
