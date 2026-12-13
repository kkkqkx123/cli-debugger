/**
 * CPU profile input parser
 *
 * Accepts a CpuProfile JSON document or folded-stacks text and normalizes
 * both into a CpuProfile so profile.diff and symbolize can share one path.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import { parsePprofTop } from "../go/pprof.js";
import type { CpuHotSpot, CpuProfile } from "../../types/index.js";

const VALID_TOOLS: readonly CpuProfile["tool"][] = [
  "perf",
  "async-profiler",
  "sample",
  "py-spy",
  "go-pprof",
  "node-cpuprof",
  "cdp",
  "pprof-rs",
  "cargo-flamegraph",
  "dotnet-trace",
  "rbspy",
  "stackprof",
  "phpspy",
  "php-spx",
  "xdebug",
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

interface FoldedSummary {
  foldedStacks: string[];
  hotSpots: CpuHotSpot[];
  totalSamples: number;
}

function summarizeFolded(text: string, source: string): FoldedSummary {
  const counts = new Map<string, number>();
  const foldedStacks: string[] = [];
  let total = 0;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const match = /^(.*\S)\s+(\d+)$/.exec(line);
    if (match === null) {
      continue;
    }
    const frames = (match[1] ?? "").trim();
    const count = Number.parseInt(match[2] ?? "0", 10);
    if (frames === "" || !Number.isFinite(count) || count <= 0) {
      continue;
    }
    const leaf = frames.split(";").map((frame) => frame.trim()).filter(Boolean).pop();
    if (leaf === undefined) {
      continue;
    }
    counts.set(leaf, (counts.get(leaf) ?? 0) + count);
    foldedStacks.push(`${frames} ${count}`);
    total += count;
  }
  if (total === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} contained no folded stacks`,
      ["Provide folded stacks such as `main;foo;bar 12` or a CpuProfile JSON document."],
    );
  }
  const hotSpots = [...counts.entries()]
    .map(([symbol, count]) => ({
      symbol,
      percentage: (count / total) * 100,
    }))
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, 50);
  return { foldedStacks, hotSpots, totalSamples: total };
}

function fromJson(parsed: unknown, source: string): CpuProfile {
  if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
    return fromFolded(parsed.join("\n"), source);
  }
  const record = asRecord(parsed);
  if (record === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Unsupported CPU profile shape in ${source}`,
      ["Provide a CpuProfile JSON object, a folded-stack array or folded-stack text."],
    );
  }
  const foldedRaw = record["foldedStacks"];
  const foldedStacks =
    Array.isArray(foldedRaw) && foldedRaw.every((item) => typeof item === "string")
      ? (foldedRaw as string[])
      : [];
  const hotSpotsRaw = record["hotSpots"];
  const hotSpots =
    Array.isArray(hotSpotsRaw)
      ? hotSpotsRaw
          .map((item) => asRecord(item))
          .filter((item): item is Record<string, unknown> => item !== undefined)
          .map((item) => {
            const selfPercentage = numberValue(item["selfPercentage"]);
            return {
              symbol: typeof item["symbol"] === "string" ? item["symbol"] : "",
              percentage: numberValue(item["percentage"]) ?? 0,
              ...(selfPercentage === undefined ? {} : { selfPercentage }),
            };
          })
          .filter((item) => item.symbol !== "")
      : [];
  const foldedSummary =
    hotSpots.length === 0 && foldedStacks.length > 0
      ? summarizeFolded(foldedStacks.join("\n"), source)
      : undefined;
  const finalHotSpots = hotSpots.length > 0 ? hotSpots : (foldedSummary?.hotSpots ?? []);
  if (finalHotSpots.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} contained no hot spots`,
      ["Provide a CpuProfile JSON document with hotSpots or foldedStacks."],
    );
  }
  const toolRaw = record["tool"];
  const tool =
    typeof toolRaw === "string" && (VALID_TOOLS as readonly string[]).includes(toolRaw)
      ? (toolRaw as CpuProfile["tool"])
      : "perf";
  return {
    tool,
    durationMs: numberValue(record["durationMs"]) ?? 0,
    sampleCount: numberValue(record["sampleCount"]) ?? (foldedSummary?.totalSamples ?? 0),
    foldedStacks: foldedStacks.length > 0 ? foldedStacks : (foldedSummary?.foldedStacks ?? []),
    hotSpots: finalHotSpots
      .sort((a, b) => b.percentage - a.percentage)
      .slice(0, 50)
      .map((item) => ({
        symbol: item.symbol,
        percentage: item.percentage,
        ...(item.selfPercentage === undefined ? {} : { selfPercentage: item.selfPercentage }),
      })),
  };
}

function fromFolded(text: string, source: string): CpuProfile {
  const summary = summarizeFolded(text, source);
  return {
    tool: "perf",
    durationMs: 0,
    sampleCount: summary.totalSamples,
    foldedStacks: summary.foldedStacks,
    hotSpots: summary.hotSpots,
  };
}

/** Parse a CpuProfile JSON document or folded-stacks text */
export function parseCpuProfileInput(text: string, source = "CPU profile input"): CpuProfile {
  const trimmed = text.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is empty`,
      ["Write a CpuProfile JSON document or folded stacks first."],
    );
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        `Failed to parse ${source} as JSON`,
        ["Check that the file contains valid JSON without trailing text."],
        { cause: error },
      );
    }
    return fromJson(parsed, source);
  }
  return fromFolded(trimmed, source);
}

/**
 * Parse a Go pprof diff input: CpuProfile JSON, folded stacks or
 * `go tool pprof -top` text. The pprof top table is detected by its
 * header markers first because folded parsing would otherwise swallow
 * the `Duration: ... = N` header line as a stack row.
 */
export function parsePprofDiffInput(
  text: string,
  source = "pprof diff input",
): CpuProfile {
  if (/Showing nodes accounting for|flat\s+flat%/i.test(text)) {
    const profile = parsePprofTop(text);
    return {
      tool: "go-pprof",
      durationMs: profile.durationMs,
      sampleCount: profile.foldedStacks.length,
      foldedStacks: profile.foldedStacks,
      hotSpots: profile.hotSpots.map((entry) => ({
        symbol: entry.function,
        percentage: entry.flatPercent,
      })),
    };
  }
  return parseCpuProfileInput(text, source);
}
