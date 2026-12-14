/**
 * Capability catalog lookup
 *
 * Query helpers over PERF_CAPABILITIES. Kept separate from the data table so
 * the catalog data (entries.ts) and the lookup semantics (matching, ordering)
 * can be reasoned about and tested independently.
 */

import type { PerfCapability } from "./definition.js";
import type { PerfRuntime } from "../types/index.js";
import { PERF_CAPABILITIES } from "./entries.js";

/** Look up a capability by canonical name (case-insensitive) */
export function getPerfCapability(name: string): PerfCapability | undefined {
  const normalized = name.trim().toLowerCase();
  return PERF_CAPABILITIES.find((entry) => entry.name === normalized);
}

/** Filter the catalog by group, runtime and recommendation */
export function filterPerfCapabilities(filter: {
  group?: string;
  runtime?: PerfRuntime;
  preferredOnly?: boolean;
} = {}): PerfCapability[] {
  return PERF_CAPABILITIES.filter((entry) => {
    if (filter.preferredOnly === true && entry.preferred !== true) {
      return false;
    }
    if (filter.group !== undefined && entry.group !== filter.group) {
      return false;
    }
    if (filter.runtime !== undefined) {
      if (entry.runtimes !== "all" && !entry.runtimes.includes(filter.runtime)) {
        return false;
      }
    }
    return true;
  });
}

/** Suggest catalog names close to an unknown input using simple prefix matching */
export function suggestPerfCapabilities(name: string, limit = 3): string[] {
  const needle = name.trim().toLowerCase();
  if (needle === "") {
    return [];
  }
  const scored = PERF_CAPABILITIES.map((entry) => {
    const candidate = entry.name.toLowerCase();
    let score = 0;
    if (candidate.startsWith(needle)) {
      score += 3;
    }
    if (candidate.includes(needle)) {
      score += 2;
    }
    if (needle.includes(candidate.split(".")[0] ?? "")) {
      score += 1;
    }
    const [domain] = needle.split(".");
    if (domain !== undefined && candidate.startsWith(`${domain}.`)) {
      score += 1;
    }
    return { name: entry.name, score };
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((entry) => entry.name);
}