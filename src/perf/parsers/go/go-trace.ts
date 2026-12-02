/**
 * Go runtime/trace summary parser
 *
 * Handles the textual summary emitted by `go tool trace -pprof`-style
 * breakdowns and the JSON exported by `go tool trace -json`, normalizing
 * goroutine, scheduler, GC and blocking sections into a TraceSummary.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { TraceSummary } from "../../types/index.js";

const KV = /^\s*([A-Za-z][A-Za-z0-9 _-]+):\s*([\d.]+)\s*(ms|s|ns|us)?\s*$/;
const GOROUTINE_LINE = /goroutine[s]?\s*[:#]?\s*(\d+)/i;
const GC_LINE = /gc\s*(?:pauses?|count)?\s*[:#]?\s*(\d+)/i;

function ms(value: number, unit?: string): number {
  if (unit === "s") {
    return value * 1000;
  }
  if (unit === "ns") {
    return value / 1e6;
  }
  if (unit === "us") {
    return value / 1000;
  }
  return value;
}

/** Parse go tool trace text or JSON summary into a TraceSummary */
export function parseGoTrace(
  output: string,
  options: { file?: string; durationMs?: number } = {},
): TraceSummary {
  const trimmed = output.trim();
  if (trimmed.startsWith("{")) {
    return parseGoTraceJson(trimmed, options);
  }

  let goroutineMax = 0;
  let goroutineCreated = 0;
  let runnableAvg = 0;
  let latencyP99Ms = 0;
  let gcCount = 0;
  let gcPauseMs = 0;
  const blocking: TraceSummary["blocking"] = [];

  for (const line of output.split("\n")) {
    const kv = KV.exec(line);
    if (kv !== null) {
      const key = (kv[1] ?? "").toLowerCase();
      const value = Number.parseFloat(kv[2] ?? "");
      if (Number.isNaN(value)) {
        continue;
      }
      const valueMs = ms(value, kv[3]);
      if (key.includes("goroutine") && key.includes("max")) {
        goroutineMax = value;
      } else if (key.includes("goroutine") && key.includes("created")) {
        goroutineCreated = value;
      } else if (key.includes("runnable")) {
        runnableAvg = value;
      } else if (key.includes("p99") || key.includes("latency")) {
        latencyP99Ms = valueMs;
      } else if (key.includes("gc") && key.includes("pause")) {
        gcPauseMs += valueMs;
      } else if (key.includes("gc") && key.includes("count")) {
        gcCount = value;
      } else if (key.includes("block") || key.includes("wait") || key.includes("sleep")) {
        blocking.push({ reason: (kv[1] ?? "").trim(), totalMs: valueMs });
      }
      continue;
    }
    const goroutines = GOROUTINE_LINE.exec(line);
    if (goroutines !== null) {
      goroutineMax = Math.max(
        goroutineMax,
        Number.parseInt(goroutines[1] ?? "0", 10) || 0,
      );
    }
    const gc = GC_LINE.exec(line);
    if (gc !== null) {
      gcCount = Math.max(gcCount, Number.parseInt(gc[1] ?? "0", 10) || 0);
    }
  }

  if (
    goroutineMax === 0 &&
    gcCount === 0 &&
    blocking.length === 0 &&
    runnableAvg === 0
  ) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse go trace summary: no trace data found",
      ["Capture a trace with /debug/pprof/trace?seconds=N first."],
    );
  }

  return {
    file: options.file ?? "",
    durationMs: options.durationMs ?? 0,
    goroutines: { max: goroutineMax, created: goroutineCreated },
    scheduler: { runnableAvg, latencyP99Ms },
    gc: { count: gcCount, totalPauseMs: gcPauseMs },
    blocking: blocking.slice(0, 20),
  };
}

function parseGoTraceJson(
  output: string,
  options: { file?: string; durationMs?: number },
): TraceSummary {
  let document: Record<string, unknown>;
  try {
    document = JSON.parse(output) as Record<string, unknown>;
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse go trace JSON: invalid JSON",
      ["Export the trace with go tool trace -json."],
      { cause: error },
    );
  }
  const goroutines = document["goroutines"] as
    | { max?: number; created?: number }
    | undefined;
  const scheduler = document["scheduler"] as
    | { runnableAvg?: number; latencyP99Ms?: number }
    | undefined;
  const gc = document["gc"] as
    | { count?: number; totalPauseMs?: number }
    | undefined;
  const blocking = Array.isArray(document["blocking"])
    ? (document["blocking"] as Array<{ reason?: string; totalMs?: number }>)
    : [];
  return {
    file: options.file ?? "",
    durationMs:
      options.durationMs ??
      (typeof document["durationMs"] === "number" ? document["durationMs"] : 0),
    goroutines: {
      max: goroutines?.max ?? 0,
      created: goroutines?.created ?? 0,
    },
    scheduler: {
      runnableAvg: scheduler?.runnableAvg ?? 0,
      latencyP99Ms: scheduler?.latencyP99Ms ?? 0,
    },
    gc: { count: gc?.count ?? 0, totalPauseMs: gc?.totalPauseMs ?? 0 },
    blocking: blocking
      .filter((entry) => typeof entry.reason === "string")
      .map((entry) => ({
        reason: String(entry.reason),
        totalMs: typeof entry.totalMs === "number" ? entry.totalMs : 0,
      }))
      .slice(0, 20),
  };
}
