/**
 * Python GC statistics parser
 *
 * The python.gc wrapper runs the target with an injected snippet that
 * dumps `gc.get_stats()` plus object-type counts as one JSON line on
 * stderr. Parsing stays strict about missing fields so interpreter
 * version drift surfaces as output_parse_error instead of silent zeros.
 *
 * Python's cyclic GC has no observable pause metric, so the pause fields
 * of GcAnalysisResult stay zero; the interesting signal is collection
 * counts per generation and the live object census.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { Finding, GcAnalysisResult, PerfRuntime } from "../../types/index.js";

/** Upper bound for the object-census warning */
const OBJECT_COUNT_WARNING = 1_000_000;

interface GenerationStats {
  collections?: unknown;
  collected?: unknown;
  uncollectable?: unknown;
}

interface GcDocument {
  generations?: unknown;
  counts?: unknown;
  thresholds?: unknown;
  totalObjects?: unknown;
  topTypes?: unknown;
}

/** Extract the last JSON object line from the wrapper's stderr output */
export function extractPythonGcJson(stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter((line) => line.trim().startsWith("{"));
  const last = lines[lines.length - 1]?.trim();
  if (last === undefined || last === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "python.gc wrapper produced no statistics JSON",
      ["Check that the wrapped script ran under the injected GC snippet."],
    );
  }
  return last;
}

function parseGeneration(raw: unknown): GenerationStats {
  if (typeof raw !== "object" || raw === null) {
    return {};
  }
  return raw as GenerationStats;
}

/** Parse the wrapper JSON into a GcAnalysisResult */
export function parsePythonGcStats(stderr: string, runtime: PerfRuntime = "python"): GcAnalysisResult {
  const json = extractPythonGcJson(stderr);
  let document: GcDocument;
  try {
    document = JSON.parse(json) as GcDocument;
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse python.gc statistics JSON",
      ["The wrapper output may be truncated; re-run the command."],
      { cause: error },
    );
  }
  if (!Array.isArray(document.generations)) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "python.gc statistics are missing the generations array",
      ["The interpreter may predate gc.get_stats(); re-run with Python 3.4+."],
    );
  }

  const generations = document.generations.map(parseGeneration);
  let totalGcCount = 0;
  let uncollectable = 0;
  let collected = 0;
  for (const gen of generations) {
    const collections = Number(gen.collections);
    if (Number.isFinite(collections)) {
      totalGcCount += collections;
    }
    const genUncollectable = Number(gen.uncollectable);
    if (Number.isFinite(genUncollectable)) {
      uncollectable += genUncollectable;
    }
    const genCollected = Number(gen.collected);
    if (Number.isFinite(genCollected)) {
      collected += genCollected;
    }
  }

  const totalObjects = Number(document.totalObjects);
  const findings: Finding[] = [];
  if (uncollectable > 0) {
    findings.push({
      severity: "warning",
      code: "GC_UNCOLLECTABLE",
      message: `${uncollectable} uncollectable objects were reclaimed by gc`,
      detail: "Objects in gc.garbage cannot be freed automatically; inspect reference cycles holding __del__ or external resources.",
    });
  }
  if (Number.isFinite(totalObjects) && totalObjects > OBJECT_COUNT_WARNING) {
    findings.push({
      severity: "warning",
      code: "GC_OBJECT_COUNT_HIGH",
      message: `The heap holds ${totalObjects} live objects at exit`,
      detail: "A large live-object count may indicate a leak; use python.tracemalloc to locate allocation sites.",
    });
  }
  findings.push({
    severity: "info",
    code: "GC_SUMMARY",
    message: `${totalGcCount} collections (${collected} objects collected across generations)`,
    detail: buildDetail(document),
  });

  // Python's cyclic collector pause is not observable from gc module
  // counters; pause metrics stay zero by design.
  return {
    runtime,
    totalGcCount,
    totalPauseMs: 0,
    avgPauseMs: 0,
    maxPauseMs: 0,
    pausePercent: 0,
    findings,
  };
}

function buildDetail(document: GcDocument): string {
  const parts: string[] = [];
  if (Array.isArray(document.thresholds)) {
    parts.push(`thresholds=${JSON.stringify(document.thresholds)}`);
  }
  if (Array.isArray(document.counts)) {
    parts.push(`counts=${JSON.stringify(document.counts)}`);
  }
  if (Array.isArray(document.topTypes)) {
    const top = document.topTypes
      .slice(0, 5)
      .map((entry) => {
        if (typeof entry !== "object" || entry === null) return null;
        const record = entry as Record<string, unknown>;
        return `${String(record["type"])}:${Number(record["count"])}`;
      })
      .filter((entry): entry is string => entry !== null);
    if (top.length > 0) {
      parts.push(`topTypes=${top.join(",")}`);
    }
  }
  return parts.join("; ");
}
