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

const JFR_METHODS = [
  "com.example.Worker.hot",
  "com.example.Service.handle",
  "com.example.Store.flush",
  "com.example.Codec.encode",
] as const;

/** Options for JFR JSON generation. */
export interface JfrGenOptions {
  /** Number of events in recording.events. */
  events: number;
  /** PRNG seed. */
  seed?: number;
}

/**
 * Generate a `jfr print --json` document with mixed GC, compilation,
 * thread-park and exception events. Covers both flat fields and the
 * nested `values` lookup path plus ISO and duration string parsing.
 */
export function generateJfrJson(options: JfrGenOptions): string {
  const random = createPrng(options.seed ?? 0x6a09e667);
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  const events: unknown[] = new Array(options.events);
  for (let index = 0; index < options.events; index += 1) {
    const startTime = new Date(base + index * 10).toISOString();
    const kind = index % 4;
    if (kind === 0) {
      events[index] = {
        type: "jdk.GarbageCollection",
        startTime,
        duration: `PT${(0.1 + random() * 0.4).toFixed(3)}S`,
      };
    } else if (kind === 1) {
      const method = JFR_METHODS[index % JFR_METHODS.length] as string;
      events[index] = {
        type: "jdk.Compilation",
        startTime,
        duration: `${Math.floor(random() * 5_000_000)} ns`,
        method,
      };
    } else if (kind === 2) {
      events[index] = {
        type: "jdk.ThreadPark",
        values: { startTime, duration: "PT0.100S" },
      };
    } else {
      events[index] = {
        eventType: "jdk.JavaExceptionThrow",
        startTime,
        exceptionClass: `java.lang.Error${Math.floor(random() * 5)}`,
      };
    }
  }
  return JSON.stringify({
    recording: {
      startTime: new Date(base).toISOString(),
      stopTime: new Date(base + options.events * 10).toISOString(),
      events,
    },
  });
}

/** Options for Node cpuprofile generation. */
export interface NodeCpuGenOptions {
  /** Number of call-tree nodes (binary-heap layout, depth ~log2). */
  nodes: number;
  /** Number of samples referencing random nodes. */
  samples: number;
  /** PRNG seed. */
  seed?: number;
}

/**
 * Generate a V8 `.cpuprofile` JSON document. Nodes form a binary-heap
 * tree so per-sample parent-link walks have logarithmic depth, matching
 * real profiles where many samples share common ancestors.
 */
export function generateNodeCpuProfileJson(options: NodeCpuGenOptions): string {
  const random = createPrng(options.seed ?? 0x510e527f);
  const nodes: unknown[] = new Array(options.nodes);
  for (let id = 1; id <= options.nodes; id += 1) {
    const children: number[] = [];
    if (id * 2 <= options.nodes) {
      children.push(id * 2);
    }
    if (id * 2 + 1 <= options.nodes) {
      children.push(id * 2 + 1);
    }
    nodes[id - 1] = {
      id,
      callFrame: {
        functionName: `fn${id % 64}`,
        url: `app${id % 8}.js`,
        lineNumber: id % 200,
      },
      hitCount: 0,
      children,
    };
  }
  const samples: number[] = new Array(options.samples);
  const timeDeltas: number[] = new Array(options.samples);
  for (let index = 0; index < options.samples; index += 1) {
    samples[index] = 1 + Math.floor(random() * options.nodes);
    timeDeltas[index] = 100;
  }
  return JSON.stringify({
    nodes,
    samples,
    timeDeltas,
    startTime: 0,
    endTime: options.samples * 100,
  });
}

/** Options for HTML report generation. */
export interface HtmlReportGenOptions {
  /** Number of timeline points (all eight signals populated). */
  points: number;
  /** Number of finding rows. */
  findings?: number;
  /** Folded-stack lines embedded to exercise the JSON appendix path. */
  foldedLines?: number;
  /** PRNG seed. */
  seed?: number;
}

/**
 * Generate a checkup-style report for `renderHtmlReport`. The timeline
 * carries every signal so all charts render; optionally embeds folded
 * stacks so the raw-JSON appendix cost is measured as well.
 */
export function generateHtmlReport(options: HtmlReportGenOptions): unknown {
  const random = createPrng(options.seed ?? 0x9b05688c);
  const timeline: Array<Record<string, number>> = new Array(options.points);
  for (let index = 0; index < options.points; index += 1) {
    timeline[index] = {
      t: index * 1000,
      cpuPercent: 10 + random() * 80,
      rssBytes: 200_000_000 + index * 4096,
      pssBytes: 150_000_000 + index * 2048,
      threadCount: 8 + (index % 24),
      gcPauseMs: index % 7,
      gcCount: index % 11 === 0 ? 1 : 0,
      ioReadBytes: 1024 * (index % 64),
      ioWriteBytes: 512 * (index % 32),
    };
  }
  const findingCount = options.findings ?? 12;
  const findings: unknown[] = new Array(findingCount);
  for (let index = 0; index < findingCount; index += 1) {
    findings[index] = {
      severity: index % 3 === 0 ? "warning" : "info",
      code: `BENCH_${index % 4}`,
      message: `Bench finding ${index} for worker ${index % 8}`,
    };
  }
  const report: Record<string, unknown> = {
    target: { pid: 4242, runtime: "jvm" },
    verdict: { kind: "cpu-bound", confidence: 0.8, summary: "CPU saturated in bench fixture" },
    findings,
    degradations: [
      { capability: "perf", reason: "bench", suggestion: "none" },
    ],
    timeline,
  };
  const foldedLines = options.foldedLines ?? 0;
  if (foldedLines > 0) {
    report["foldedStacks"] = generateFoldedStacks({
      lines: foldedLines,
      seed: (options.seed ?? 0x9b05688c) ^ 0xf01ded,
    });
  }
  return report;
}

/** Options for pprof top generation. */
export interface PprofTopGenOptions {
  /** Number of hotspot rows. */
  rows: number;
  /** PRNG seed. */
  seed?: number;
}

/** Generate `go tool pprof -top` text with the given row count. */
export function generatePprofTop(options: PprofTopGenOptions): string {
  const random = createPrng(options.seed ?? 0x85ebca6b);
  const lines = [
    "File: benchcpu",
    "Build ID: bench",
    "Type: cpu",
    "Time: 2026-12-07 00:00:00 UTC",
    "Duration: 5s, Total samples = 4.90s (98.00%)",
    "Showing nodes accounting for 4.90s, 100% of 4.90s total",
    "      flat  flat%   sum%        cum   cum%",
  ];
  for (let index = 0; index < options.rows; index += 1) {
    const flat = (random() * 2).toFixed(2);
    const flatPercent = (random() * 40).toFixed(2);
    const sumPercent = (50 + random() * 50).toFixed(2);
    const cum = (random() * 3).toFixed(2);
    const cumPercent = (50 + random() * 50).toFixed(2);
    lines.push(
      `     ${flat}s ${flatPercent}% ${sumPercent}%      ${cum}s   ${cumPercent}%  bench.Func${index % 64} (inline)`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Options for massif generation. */
export interface MassifGenOptions {
  /** Number of snapshots. */
  snapshots: number;
  /** PRNG seed. */
  seed?: number;
}

/** Generate `massif.out` text with the given snapshot count. */
export function generateMassif(options: MassifGenOptions): string {
  const random = createPrng(options.seed ?? 0xc2b2ae35);
  const lines: string[] = ["desc: bench", "cmd: bench", "time_unit: i"];
  for (let snapshot = 0; snapshot < options.snapshots; snapshot += 1) {
    const heap = 1_000_000 + Math.floor(random() * 9_000_000);
    lines.push(
      "#-----------",
      `snapshot=${snapshot}`,
      "#-----------",
      `time=${snapshot * 1_000_000}`,
      `mem_heap_B=${heap}`,
      `mem_heap_extra_B=${Math.floor(heap / 10)}`,
      `heap_tree=bench::alloc${snapshot % 32}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Options for thread-dump generation. */
export interface ThreadDumpGenOptions {
  /** Number of threads. */
  threads: number;
  /** PRNG seed. */
  seed?: number;
}

/** Generate `jstack -l` text with the given thread count. */
export function generateThreadDump(options: ThreadDumpGenOptions): string {
  const random = createPrng(options.seed ?? 0x27b70a85);
  const states = ["RUNNABLE", "TIMED_WAITING", "WAITING", "BLOCKED"];
  const lines = [
    "2026-12-07 00:00:00",
    "Full thread dump OpenJDK 64-Bit Server VM (bench)",
    "",
  ];
  for (let index = 1; index <= options.threads; index += 1) {
    const state = states[index % states.length] as string;
    const frames = 2 + Math.floor(random() * 5);
    lines.push(
      `"worker-${index}" #${index} prio=5 tid=0x00007f${index.toString(16)} nid=${1000 + index} waiting on condition  [0x1234]`,
      `   java.lang.Thread.State: ${state}`,
    );
    for (let frame = 0; frame < frames; frame += 1) {
      lines.push(
        `\tat com.example.Worker${frame % 4}.run(Worker.java:${10 + ((index + frame) % 90)})`,
      );
    }
    lines.push("", "   Locked ownable synchronizers:", "\t- None", "");
  }
  return `${lines.join("\n")}\n`;
}
