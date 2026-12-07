/**
 * Deterministic workload generators for perf native-engine baselines.
 *
 * All generators use a fixed-seed PRNG so repeated runs produce identical
 * inputs. Generation cost is never measured: build every workload once at
 * module scope and reuse it inside bench callbacks.
 */

import type { CpuProfile } from "../types/index.js";
import type {
  AsyncCommandHandle,
  CommandRunOptions,
  ExternalCommandRunner,
} from "../runners/runner.js";
import type { CommandResult } from "../types/index.js";

/** Fixed-seed PRNG (mulberry32) for reproducible workloads. */
export function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const FRAME_MODULES = [
  "main",
  "serve",
  "handleRequest",
  "dispatch",
  "executeQuery",
  "serialize",
  "deserialize",
  "compress",
  "encrypt",
  "hashObject",
  "renderFrame",
  "layoutTree",
  "parseJson",
  "walkHeap",
  "sweepArena",
  "scheduleTask",
  "pollEvents",
  "writeBuffer",
  "readSocket",
  "flushBatch",
] as const;

const NATIVE_LIBRARIES = [
  "libc.so.6",
  "libstdc++.so.6",
  "libpthread.so.0",
  "libjemalloc.so.2",
  "app",
  "worker",
] as const;

/** Options for folded-stack generation. */
export interface FoldedGenOptions {
  /** Number of folded lines to emit. */
  lines: number;
  /** Minimum stack depth (frames per line). */
  minDepth?: number;
  /** Maximum stack depth (frames per line). */
  maxDepth?: number;
  /** Distinct frame names available to the generator. */
  framePool?: number;
  /** Emit a hex address frame every N lines (0 disables). */
  addressEvery?: number;
  /** Emit a JIT marker frame every N lines (0 disables). */
  jitEvery?: number;
  /** PRNG seed. */
  seed?: number;
}

function frameName(index: number): string {
  const module = FRAME_MODULES[index % FRAME_MODULES.length] as string;
  const library = NATIVE_LIBRARIES[
    Math.floor(index / FRAME_MODULES.length) % NATIVE_LIBRARIES.length
  ] as string;
  return `${library}::${module}${index >= FRAME_MODULES.length * NATIVE_LIBRARIES.length ? `_${index}` : ""}`;
}

/**
 * Generate folded-stack text (`frame;frame count` per line) with a bounded
 * frame pool so aggregation actually merges duplicate stacks.
 */
export function generateFoldedStacks(options: FoldedGenOptions): string[] {
  const minDepth = options.minDepth ?? 4;
  const maxDepth = options.maxDepth ?? 12;
  const framePool = options.framePool ?? 2000;
  const addressEvery = options.addressEvery ?? 0;
  const jitEvery = options.jitEvery ?? 0;
  const random = createPrng(options.seed ?? 0x9e3779b9);
  const lines: string[] = new Array(options.lines);
  for (let line = 0; line < options.lines; line += 1) {
    const depth = minDepth + Math.floor(random() * (maxDepth - minDepth + 1));
    const frames: string[] = new Array(depth);
    for (let level = 0; level < depth; level += 1) {
      frames[level] = frameName(Math.floor(random() * framePool));
    }
    if (addressEvery > 0 && line % addressEvery === 0) {
      const address = `0x${(0x400000 + line * 16).toString(16)}`;
      frames[frames.length - 1] = address;
    } else if (jitEvery > 0 && line % jitEvery === 0) {
      frames[0] = "<<jit compiled code>>";
    }
    const count = 1 + Math.floor(random() * 9);
    lines[line] = `${frames.join(";")} ${count}`;
  }
  return lines;
}

/** Render folded lines as `perf report --stdio` table rows for parser input. */
export function toPerfReportTable(folded: string[]): string {
  const rows = new Array<string>(folded.length);
  for (let index = 0; index < folded.length; index += 1) {
    const line = folded[index] as string;
    const separator = line.lastIndexOf(" ");
    const stack = line.slice(0, separator);
    const samples = Number.parseInt(line.slice(separator + 1), 10);
    const total = 1000;
    const share = ((samples / total) * 100).toFixed(2);
    const leaf = stack.split(";").pop() ?? "unknown";
    rows[index] =
      `    ${share}%     ${(Number.parseFloat(share) / 2).toFixed(2)}%  4242  4242  [.] ${leaf}`;
  }
  return `# Samples: ${folded.length}\n# Overhead  Command  Pid  Tid  Symbol\n${rows.join("\n")}\n`;
}

/** Build a CpuProfile fixture from folded lines. */
export function profileFromFolded(
  folded: string[],
  tool: CpuProfile["tool"] = "perf",
): CpuProfile {
  const counts = new Map<string, number>();
  let sampleCount = 0;
  for (const line of folded) {
    const separator = line.lastIndexOf(" ");
    const stack = line.slice(0, separator);
    const samples = Number.parseInt(line.slice(separator + 1), 10);
    sampleCount += samples;
    const leaf = stack.split(";").pop() ?? stack;
    counts.set(leaf, (counts.get(leaf) ?? 0) + samples);
  }
  const hotSpots = [...counts.entries()]
    .map(([symbol, samples]) => ({
      symbol,
      percentage: sampleCount === 0 ? 0 : (samples / sampleCount) * 100,
    }))
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 50);
  return {
    tool,
    durationMs: 5000,
    sampleCount,
    foldedStacks: folded,
    hotSpots,
  };
}

/** Build hotspot lists of a given size with stable percentages. */
export function generateHotSpots(
  size: number,
): Array<{ symbol: string; percentage: number }> {
  const random = createPrng(0x51ed270b);
  const entries = new Array<{ symbol: string; percentage: number }>(size);
  for (let index = 0; index < size; index += 1) {
    entries[index] = {
      symbol: frameName(index),
      percentage: random() * 100,
    };
  }
  return entries;
}

/** Build a minimal checkup-style report for unified-metric extraction. */
export function generateUnifiedReport(pointCount: number): unknown {
  const timeline: Array<Record<string, number>> = new Array(pointCount);
  for (let index = 0; index < pointCount; index += 1) {
    timeline[index] = {
      cpuPercent: 10 + (index % 40),
      rssBytes: 200_000_000 + index * 4096,
      gcPauseMs: index % 7,
      gcCount: index,
    };
  }
  return {
    target: { runtime: "jvm" },
    sections: {
      process: { cpuPercent: 42.5, rssBytes: 512_000_000, threadCount: 24 },
      memory: { heapUsage: { used: 256_000_000 } },
      gc: { totalPauseMs: 120.5, totalGcCount: 17 },
    },
    timeline,
  };
}

/**
 * Fake command runner that answers addr2line-style queries from a canned
 * function/file pair list. Used to benchmark the in-process backfill path
 * of the symbolization pipeline without spawning external tools.
 */
export function createFakeSymbolRunner(
  addresses: string[],
  locationFor: (address: string) => { func: string; file: string },
): ExternalCommandRunner & { calls: number } {
  let calls = 0;
  const run = async (
    _executable: string,
    args: string[],
    _options: CommandRunOptions = {},
  ): Promise<CommandResult> => {
    calls += 1;
    const queried = args.filter((arg) => arg.startsWith("0x"));
    const lines: string[] = [];
    for (const address of queried) {
      if (!addresses.includes(address)) {
        lines.push("??", "??:0");
        continue;
      }
      const location = locationFor(address);
      lines.push(location.func, location.file);
    }
    return {
      exitCode: 0,
      stdout: `${lines.join("\n")}\n`,
      stderr: "",
      durationMs: 0,
    };
  };
  return {
    get calls(): number {
      return calls;
    },
    run,
    runAsync: async (
      executable: string,
      args: string[],
      options: CommandRunOptions = {},
    ): Promise<AsyncCommandHandle> => {
      const result = await run(executable, args, options);
      return { cancel: async () => undefined, wait: async () => result };
    },
  };
}
