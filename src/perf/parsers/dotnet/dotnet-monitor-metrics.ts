/**
 * dotnet-monitor Prometheus metrics parser
 *
 * dotnet-monitor exposes GC counters over `/metrics` in Prometheus text
 * format. This parser maps the GC series into the same sample names as
 * `dotnet-counters collect`, so both channels share the GC summary model.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { DotnetCounterSample, DotnetCountersSummary } from "./dotnet-counters.js";
import { aggregateDotnetCounters } from "./dotnet-counters.js";

const SAMPLE =
  /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{(.*)\})?\s+(-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)(?:\s+\d+)?\s*$/;

const LABEL = /([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

function parseLabels(raw: string | undefined): Record<string, string> {
  if (raw === undefined) {
    return {};
  }
  const labels: Record<string, string> = {};
  for (const match of raw.matchAll(LABEL)) {
    const key = match[1];
    const value = match[2];
    if (key !== undefined && value !== undefined) {
      labels[key] = value;
    }
  }
  return labels;
}

function toSample(
  metric: string,
  labels: Record<string, string>,
  value: number,
): DotnetCounterSample | undefined {
  if (metric.includes("gc_collections_total")) {
    const generation = labels["generation"] ?? labels["gen"] ?? "0";
    return { name: `gen-${generation}-gc-count`, value };
  }
  if (metric.includes("pause_time_seconds_total")) {
    return { name: "gc-pause-time", value: value * 1000 };
  }
  if (metric.includes("time_in_gc")) {
    return { name: "time-in-gc", value };
  }
  if (metric.startsWith("dotnet_")) {
    return { name: metric, value };
  }
  return undefined;
}

/** Parse dotnet-monitor `/metrics` Prometheus text into GC statistics */
export function parseDotnetMonitorMetrics(
  text: string,
  durationMs = 10_000,
): DotnetCountersSummary {
  const samples: DotnetCounterSample[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const match = SAMPLE.exec(trimmed);
    if (match === null) {
      continue;
    }
    const metric = match[1];
    const value = Number.parseFloat(match[3] ?? "");
    if (metric === undefined || Number.isNaN(value)) {
      continue;
    }
    const sample = toSample(metric, parseLabels(match[2]), value);
    if (sample !== undefined) {
      samples.push(sample);
    }
  }
  if (samples.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse dotnet-monitor metrics",
      [
        "Verify the endpoint returns Prometheus text from /metrics.",
        "Use dotnet-counters when the metrics format differs.",
      ],
    );
  }
  return aggregateDotnetCounters(samples, durationMs);
}
