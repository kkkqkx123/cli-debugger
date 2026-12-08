/**
 * dotnet-counters output parser
 *
 * Accepts the JSON-lines output of `dotnet-counters collect --format json`
 * and the CSV variant. GC counters are normalized into GcAnalysisResult.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type {
  Finding,
  GcAnalysisResult,
  PerfRuntime,
} from "../../types/index.js";

/** One counter sample */
export interface DotnetCounterSample {
  provider?: string;
  name: string;
  value: number;
  timestamp?: string;
}

/** Aggregated counters summary */
export interface DotnetCountersSummary {
  samples: DotnetCounterSample[];
  totalGcCount: number;
  totalPauseMs: number;
  avgPauseMs: number;
  maxPauseMs: number;
  pausePercent: number;
}

/** Normalize dotnet-counters display names to the slugs used by aggregation */
function normalizeCounterName(name: string): string {
  const compact = name.toLowerCase().replace(/\s+/g, " ").trim();
  const gen = /^gen (\d) gc count/.exec(compact);
  if (gen !== null) {
    return `gen-${gen[1]}-gc-count`;
  }
  if (compact.includes("time in gc")) {
    return "time-in-gc";
  }
  if (compact.includes("time paused by gc")) {
    return "gc-pause-time";
  }
  return name;
}

function parseJsonDocument(text: string): DotnetCounterSample[] {
  try {
    const parsed = JSON.parse(text) as {
      Events?: Array<{
        provider?: string;
        ProviderName?: string;
        name?: string;
        Name?: string;
        value?: number;
        Value?: number;
        timestamp?: string;
        Timestamp?: string;
      }>;
    };
    if (!Array.isArray(parsed.Events)) {
      return [];
    }
    const samples: DotnetCounterSample[] = [];
    for (const event of parsed.Events) {
      const rawName = event.name ?? event.Name;
      const value = event.value ?? event.Value;
      if (rawName === undefined || typeof value !== "number") {
        continue;
      }
      const provider = event.provider ?? event.ProviderName;
      const timestamp = event.timestamp ?? event.Timestamp;
      samples.push({
        name: normalizeCounterName(rawName),
        value,
        ...(provider === undefined ? {} : { provider }),
        ...(timestamp === undefined ? {} : { timestamp }),
      });
    }
    return samples;
  } catch {
    return [];
  }
}

function parseJsonLines(lines: string[]): DotnetCounterSample[] {
  const samples: DotnetCounterSample[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as {
        ProviderName?: string;
        provider?: string;
        DisplayName?: string;
        displayName?: string;
        Name?: string;
        name?: string;
        Value?: number;
        value?: number;
        Timestamp?: string;
        timestamp?: string;
      };
      const rawName =
        parsed.DisplayName ?? parsed.displayName ?? parsed.Name ?? parsed.name;
      const value = parsed.Value ?? parsed.value;
      if (rawName === undefined || typeof value !== "number") {
        continue;
      }
      const provider = parsed.ProviderName ?? parsed.provider;
      const timestamp = parsed.Timestamp ?? parsed.timestamp;
      samples.push({
        name: normalizeCounterName(rawName),
        value,
        ...(provider === undefined ? {} : { provider }),
        ...(timestamp === undefined ? {} : { timestamp }),
      });
    } catch {
      // Skip malformed lines; dotnet-counters can interleave status text.
    }
  }
  return samples;
}

function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? "";
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (char === "," && !quoted) {
      cells.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

function parseCsv(lines: string[]): DotnetCounterSample[] {
  const headerIndex = lines.findIndex((line) =>
    /counter\s*name|"counter name"/i.test(line),
  );
  if (headerIndex < 0) {
    return [];
  }
  const header = splitCsv(lines[headerIndex] ?? "").map((cell) =>
    cell.toLowerCase().replace(/"/g, ""),
  );
  const nameIndex = header.findIndex((cell) => cell.includes("counter name"));
  const valueIndex = header.findIndex(
    (cell) =>
      cell === "value" || (cell.includes("mean") && cell.includes("increment")),
  );
  const providerIndex = header.findIndex((cell) => cell.includes("provider"));
  if (nameIndex < 0 || valueIndex < 0) {
    return [];
  }
  const samples: DotnetCounterSample[] = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (line.trim() === "") {
      continue;
    }
    const cells = splitCsv(line);
    const name = cells[nameIndex];
    const rawValue = cells[valueIndex];
    if (name === undefined || rawValue === undefined) {
      continue;
    }
    const value = Number.parseFloat(rawValue);
    if (Number.isNaN(value)) {
      continue;
    }
    const provider = providerIndex < 0 ? undefined : cells[providerIndex];
    samples.push({
      name: normalizeCounterName(name),
      value,
      ...(provider === undefined || provider === "" ? {} : { provider }),
    });
  }
  return samples;
}

function maxByName(samples: DotnetCounterSample[], name: string): number {
  return samples
    .filter((sample) => sample.name === name)
    .reduce((max, sample) => Math.max(max, sample.value), 0);
}

/** Parse dotnet-counters JSON or CSV output */
export function parseDotnetCounters(
  text: string,
  durationMs = 10_000,
): DotnetCountersSummary {
  const lines = text.split("\n");
  let samples = parseJsonDocument(text);
  if (samples.length === 0) {
    samples = parseJsonLines(lines);
  }
  if (samples.length === 0) {
    samples = parseCsv(lines);
  }
  if (samples.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse dotnet-counters output",
      [
        "Use dotnet-counters collect --format json or --format csv.",
        "For dotnet-monitor /metrics output, use parseDotnetMonitorMetrics.",
      ],
    );
  }
  return aggregateDotnetCounters(samples, durationMs);
}

/** Aggregate raw counter samples into GC statistics */
export function aggregateDotnetCounters(
  samples: DotnetCounterSample[],
  durationMs = 10_000,
): DotnetCountersSummary {
  const gen0 = maxByName(samples, "gen-0-gc-count");
  const gen1 = maxByName(samples, "gen-1-gc-count");
  const gen2 = maxByName(samples, "gen-2-gc-count");
  const totalGcCount = gen0 + gen1 + gen2;
  const pausePercent = Math.max(
    maxByName(samples, "time-in-gc"),
    maxByName(samples, "gc-pause-time-percentage"),
  );
  const explicitPauseMs = maxByName(samples, "gc-pause-time");
  const totalPauseMs =
    explicitPauseMs > 0 ? explicitPauseMs : (pausePercent / 100) * durationMs;
  const count = Math.max(totalGcCount, 1);
  return {
    samples,
    totalGcCount,
    totalPauseMs,
    avgPauseMs: totalPauseMs / count,
    maxPauseMs: totalPauseMs / count,
    pausePercent,
  };
}

/** Convert a counters summary into a GcAnalysisResult */
export function dotnetCountersToGc(
  summary: DotnetCountersSummary,
  runtime: PerfRuntime = "dotnet",
): GcAnalysisResult {
  const findings: Finding[] = [];
  if (summary.pausePercent > 20) {
    findings.push({
      severity: "critical",
      code: "GC_PAUSE_PERCENT_HIGH",
      message: `GC time share is ${summary.pausePercent.toFixed(1)}%`,
    });
  } else if (summary.pausePercent > 10) {
    findings.push({
      severity: "warning",
      code: "GC_FREQUENT",
      message: `GC time share is ${summary.pausePercent.toFixed(1)}%`,
    });
  }
  if (summary.totalGcCount === 0) {
    findings.push({
      severity: "info",
      code: "GC_METRICS_PARTIAL",
      message: "No GC counters were observed in the sampling window",
    });
  }
  return {
    runtime,
    totalGcCount: summary.totalGcCount,
    totalPauseMs: summary.totalPauseMs,
    avgPauseMs: summary.avgPauseMs,
    maxPauseMs: summary.maxPauseMs,
    pausePercent: summary.pausePercent,
    findings,
  };
}

/** Convert a counters summary into a 0-100 string for reports */
export function summarizeDotnetCounters(
  summary: DotnetCountersSummary,
): string {
  return `gc=${summary.totalGcCount} pause=${summary.pausePercent.toFixed(1)}%`;
}
