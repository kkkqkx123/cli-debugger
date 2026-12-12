/**
 * SDK perf query
 *
 * Pure helpers over collected profiles and dumps.
 */

import type { CpuHotSpot, CpuProfile, MemoryProfile } from "../../perf/types/index.js";
import type { ThreadDump } from "../../perf/types/index.js";

/** Options for hotspot and stack filtering */
export interface PerfHotspotFilter {
  top?: number;
  pattern?: string | RegExp;
}

/**
 * Return hotspots ordered by percentage, limited to top rows.
 * @deprecated Use `createPerfQuery().topHotspots(...)`. Removed in the next major version.
 */
export function topHotspots(profile: CpuProfile, top = 10): CpuHotSpot[] {
  const ordered = [...profile.hotSpots].sort((left, right) => right.percentage - left.percentage);
  return ordered.slice(0, Math.max(0, top));
}

/**
 * Filter folded stacks by substring or pattern.
 * @deprecated Use `createPerfQuery().filterStacks(...)`. Removed in the next major version.
 */
export function filterStacks(profile: CpuProfile, pattern: string | RegExp): string[] {
  if (typeof pattern === "string") {
    return profile.foldedStacks.filter((stack) => stack.includes(pattern));
  }
  return profile.foldedStacks.filter((stack) => pattern.test(stack));
}

/**
 * Summarize native or managed heap allocations.
 * @deprecated Use `createPerfQuery().summarizeMemory(...)`. Removed in the next major version.
 */
export function summarizeMemory(
  profile: MemoryProfile,
  top = 10,
): Array<{ location: string; sizeBytes: number; count: number }> {
  const ordered = [...profile.topAllocs].sort((left, right) => right.sizeBytes - left.sizeBytes);
  return ordered.slice(0, Math.max(0, top));
}

/**
 * Extract deadlock cycles from a thread dump.
 * @deprecated Use `createPerfQuery().findDeadlocks(...)`. Removed in the next major version.
 */
export function findDeadlocks(dump: ThreadDump): string[][] {
  return dump.deadlocks ?? [];
}

/** Query module bound to no session; operates on collected values */
export function createPerfQuery() {
  return {
    topHotspots: (profile: CpuProfile, top?: number): CpuHotSpot[] =>
      topHotspots(profile, top ?? 10),
    filterStacks: (profile: CpuProfile, pattern: string | RegExp): string[] =>
      filterStacks(profile, pattern),
    summarizeMemory: (
      profile: MemoryProfile,
      top?: number,
    ): Array<{ location: string; sizeBytes: number; count: number }> =>
      summarizeMemory(profile, top ?? 10),
    findDeadlocks: (dump: ThreadDump): string[][] => findDeadlocks(dump),
    filterHotspots: (profile: CpuProfile, filter: PerfHotspotFilter = {}): CpuHotSpot[] => {
      const spots = topHotspots(profile, filter.top ?? 10);
      if (filter.pattern === undefined) {
        return spots;
      }
      if (typeof filter.pattern === "string") {
        return spots.filter((spot) => spot.symbol.includes(filter.pattern as string));
      }
      return spots.filter((spot) => (filter.pattern as RegExp).test(spot.symbol));
    },
  } as const;
}

/** Type of the perf query module */
export type PerfQueryModule = ReturnType<typeof createPerfQuery>;
