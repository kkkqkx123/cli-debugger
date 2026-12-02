/**
 * valgrind massif output parser
 *
 * Parses massif.out snapshots (`snapshot=N`, `mem_heap_B=...`) into a
 * MemoryProfile with peak bytes, top allocation sites and a timeline.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { MemoryProfile } from "../../types/index.js";

const SNAPSHOT = /^snapshot=(\d+)/;
const HEAP = /^mem_heap_B=(\d+)/;
const HEAP_EXTRA = /^mem_heap_extra_B=(\d+)/;
const TIME = /^time=([\d.]+)/;
const HEAP_TREE = /^heap_tree=(.+)$/;

function num(raw: string): number {
  const value = Number.parseInt(raw, 10);
  return Number.isNaN(value) ? 0 : value;
}

/** Parse massif.out text into a MemoryProfile */
export function parseMassif(output: string): MemoryProfile {
  const timeline: MemoryProfile["timeline"] = [];
  let current = { t: 0, heapBytes: 0, heapExtraBytes: 0 };
  let inSnapshot = false;
  let peakBytes = 0;
  const allocCounts = new Map<string, { sizeBytes: number; count: number }>();

  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const snapshot = SNAPSHOT.exec(line);
    if (snapshot !== null) {
      if (inSnapshot) {
        timeline.push({ ...current });
        peakBytes = Math.max(peakBytes, current.heapBytes);
      }
      inSnapshot = true;
      current = { t: 0, heapBytes: 0, heapExtraBytes: 0 };
      continue;
    }
    const heap = HEAP.exec(line);
    if (heap !== null) {
      current.heapBytes = num(heap[1] ?? "0");
      continue;
    }
    const extra = HEAP_EXTRA.exec(line);
    if (extra !== null) {
      current.heapExtraBytes = num(extra[1] ?? "0");
      continue;
    }
    const time = TIME.exec(line);
    if (time !== null) {
      const value = Number.parseFloat(time[1] ?? "0");
      current.t = Number.isNaN(value) ? 0 : value / 1000;
      continue;
    }
    const tree = HEAP_TREE.exec(line);
    if (tree !== null) {
      const location = (tree[1] ?? "").trim();
      if (location !== "" && location !== "empty") {
        const entry = allocCounts.get(location) ?? { sizeBytes: 0, count: 0 };
        entry.count += 1;
        entry.sizeBytes += current.heapBytes;
        allocCounts.set(location, entry);
      }
    }
  }
  if (inSnapshot) {
    timeline.push({ ...current });
    peakBytes = Math.max(peakBytes, current.heapBytes);
  }

  if (timeline.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse massif output: no snapshots found",
      ["Verify massif ran with --massif-out-file and produced snapshots."],
    );
  }

  const topAllocs = [...allocCounts.entries()]
    .map(([location, value]) => ({ location, ...value }))
    .sort((a, b) => b.sizeBytes - a.sizeBytes)
    .slice(0, 20);

  return { tool: "massif", peakBytes, topAllocs, timeline };
}
