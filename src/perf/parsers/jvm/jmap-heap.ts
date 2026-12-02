/**
 * Heap summary parsers
 *
 * JDK 9 removed `jmap -heap`. Modern runtimes expose the same data through
 * `jcmd <pid> GC.heap_info`, `jcmd <pid> VM.flags` and `jcmd <pid> VM.version`.
 * This module parses those outputs plus the legacy JDK 8 `jmap -heap` format.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { GcConfig, HeapGeneration, HeapSummary } from "../../types/index.js";

/** Heap usage parsed from GC.heap_info */
export interface ParsedHeapInfo {
  usedBytes: number;
  committedBytes: number;
  metaspaceUsedBytes?: number;
  metaspaceCommittedBytes?: number;
}

/** Heap flags parsed from VM.flags */
export interface ParsedVmFlags {
  initialBytes?: number;
  maxBytes?: number;
  collector: string;
  gcThreads?: number;
}

function parseSizeBytes(raw: string): number | undefined {
  const match = /^([\d.]+)\s*([KMG]?)$/i.exec(raw.trim());
  if (match === null) {
    return undefined;
  }
  const value = Number.parseFloat(match[1] ?? "");
  if (Number.isNaN(value)) {
    return undefined;
  }
  const unit = (match[2] ?? "").toUpperCase();
  if (unit === "K") {
    return Math.round(value * 1024);
  }
  if (unit === "M") {
    return Math.round(value * 1024 * 1024);
  }
  if (unit === "G") {
    return Math.round(value * 1024 * 1024 * 1024);
  }
  return Math.round(value);
}

/**
 * Parse `jcmd <pid> GC.heap_info` output.
 * Example: `garbage-first heap   total 118784K, used 2364K [...]`
 */
export function parseHeapInfo(output: string): ParsedHeapInfo {
  const modernMatch =
    /total\s+reserved\s+([\d.]+\s*[KMG]?),\s*committed\s+([\d.]+\s*[KMG]?),\s*used\s+([\d.]+\s*[KMG]?)/i.exec(
      output,
    );
  const legacyMatch =
    /total\s+([\d.]+\s*[KMG]?),\s*used\s+([\d.]+\s*[KMG]?)/i.exec(output);
  if (modernMatch === null && legacyMatch === null) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse GC.heap_info output: heap total/used not found",
      ["Check that the target is a running JVM."],
    );
  }
  const committedRaw = modernMatch?.[2] ?? legacyMatch?.[1] ?? "";
  const usedRaw = modernMatch?.[3] ?? legacyMatch?.[2] ?? "";
  const committedBytes = parseSizeBytes(committedRaw);
  const usedBytes = parseSizeBytes(usedRaw);
  if (committedBytes === undefined || usedBytes === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse GC.heap_info output: invalid heap sizes",
      ["Check that the target is a running JVM."],
    );
  }
  const result: ParsedHeapInfo = { usedBytes, committedBytes };
  const metaspaceMatch =
    /Metaspace\s+used\s+([\d.]+\s*[KMG]?),\s*committed\s+([\d.]+\s*[KMG]?)/i.exec(
      output,
    );
  if (metaspaceMatch !== null) {
    const used = parseSizeBytes(metaspaceMatch[1] ?? "");
    const committed = parseSizeBytes(metaspaceMatch[2] ?? "");
    if (used !== undefined) {
      result.metaspaceUsedBytes = used;
    }
    if (committed !== undefined) {
      result.metaspaceCommittedBytes = committed;
    }
  }
  return result;
}

/** Parse the `-XX:InitialHeapSize` / `-XX:MaxHeapSize` flags */
export function parseVmFlags(output: string): ParsedVmFlags {
  const initialMatch = /-XX:InitialHeapSize=(\d+)/.exec(output);
  const maxMatch = /-XX:MaxHeapSize=(\d+)/.exec(output);
  const threadsMatch = /-XX:ConcGCThreads=(\d+)/.exec(output);
  const parallelMatch = /-XX:ParallelGCThreads=(\d+)/.exec(output);

  let collector = "Unknown";
  if (output.includes("UseG1GC")) {
    collector = "G1";
  } else if (output.includes("UseZGC")) {
    collector = "ZGC";
  } else if (output.includes("UseShenandoahGC")) {
    collector = "Shenandoah";
  } else if (output.includes("UseParallelGC")) {
    collector = "Parallel";
  } else if (output.includes("UseSerialGC")) {
    collector = "Serial";
  } else if (output.includes("UseConcMarkSweepGC")) {
    collector = "CMS";
  }

  const result: ParsedVmFlags = { collector };
  if (initialMatch?.[1] !== undefined) {
    result.initialBytes = Number.parseInt(initialMatch[1], 10);
  }
  if (maxMatch?.[1] !== undefined) {
    result.maxBytes = Number.parseInt(maxMatch[1], 10);
  }
  const threadsRaw = threadsMatch?.[1] ?? parallelMatch?.[1];
  if (threadsRaw !== undefined) {
    const threads = Number.parseInt(threadsRaw, 10);
    if (!Number.isNaN(threads)) {
      result.gcThreads = threads;
    }
  }
  return result;
}

/** Extract a single-line version from `jcmd <pid> VM.version` */
export function parseVmVersion(output: string): string {
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || /^\d+:$/.test(line)) {
      continue;
    }
    return line;
  }
  throw new PerfError(
    PerfErrorCode.OutputParseError,
    "Failed to parse VM.version output: empty response",
    ["Check that the target is a running JVM."],
  );
}

/** Combine jcmd outputs into a HeapSummary */
export function buildHeapSummary(options: {
  heapInfoOutput: string;
  vmFlagsOutput: string;
  vmVersionOutput: string;
  generations?: HeapGeneration[];
}): HeapSummary {
  const heapInfo = parseHeapInfo(options.heapInfoOutput);
  const flags = parseVmFlags(options.vmFlagsOutput);
  const vmVersion = parseVmVersion(options.vmVersionOutput);
  const gcConfig: GcConfig = { collector: flags.collector };
  if (flags.gcThreads !== undefined) {
    gcConfig.threads = flags.gcThreads;
  }
  return {
    vmVersion,
    heapConfig: {
      initial: flags.initialBytes ?? heapInfo.committedBytes,
      max: flags.maxBytes ?? heapInfo.committedBytes,
    },
    heapUsage: {
      used: heapInfo.usedBytes,
      committed: heapInfo.committedBytes,
    },
    generations: options.generations ?? [],
    gcConfig,
  };
}

/**
 * Parse legacy JDK 8 `jmap -heap` output.
 * Kept for version compatibility; JDK 9+ uses buildHeapSummary instead.
 */
export function parseLegacyJmapHeap(output: string): {
  vmVersion: string;
  usedBytes: number;
  committedBytes: number;
  collector: string;
} {
  const versionMatch =
    /using (?:thread-local object allocation\.)?\s*\n?.*?(\S+ VM .*)/.exec(
      output,
    );
  const usedMatch = /used\s*=\s*(\d+)\s*\(/.exec(output);
  const capacityMatch = /capacity\s*=\s*(\d+)\s*\(/.exec(output);
  const collectorMatch = /(G1|Parallel|Serial|CMS|ZGC|Shenandoah)/.exec(output);
  if (usedMatch === null || capacityMatch === null) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse jmap -heap output: heap usage not found",
      ["Use jcmd GC.heap_info on JDK 9+ targets."],
    );
  }
  return {
    vmVersion:
      versionMatch?.[1]?.trim() ??
      output.split("\n")[0]?.trim() ??
      "Unknown VM",
    usedBytes: Number.parseInt(usedMatch[1] ?? "0", 10),
    committedBytes: Number.parseInt(capacityMatch[1] ?? "0", 10),
    collector: collectorMatch?.[1] ?? "Unknown",
  };
}
