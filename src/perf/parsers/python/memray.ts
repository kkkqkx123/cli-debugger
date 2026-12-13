/**
 * memray flamegraph JSON parser
 *
 * memray writes a flame-graph JSON next to the HTML report. The exact
 * shape drifted across memray releases, so this parser accepts a tree of
 * allocation nodes ({name|func|function, value|total|size, children}) in
 * either a top-level array or under a container key. Anything else is a
 * parse error and the caller keeps the raw artifact for inspection.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { MemoryProfile } from "../../types/index.js";

interface MemrayNode {
  name?: unknown;
  func?: unknown;
  function?: unknown;
  frame?: unknown;
  value?: unknown;
  total?: unknown;
  size?: unknown;
  count?: unknown;
  children?: unknown;
}

const NODE_KEYS = ["flamegraph", "nodes", "allocations", "traceGraph"] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nodeLabel(node: MemrayNode): string | undefined {
  for (const key of ["name", "func", "function", "frame"] as const) {
    const value = node[key];
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }
  return undefined;
}

function nodeValue(node: MemrayNode): number | undefined {
  for (const key of ["value", "total", "size"] as const) {
    const value = node[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return undefined;
}

function nodeChildren(node: MemrayNode): MemrayNode[] {
  if (!Array.isArray(node.children)) {
    return [];
  }
  return node.children.filter(
    (child): child is MemrayNode =>
      typeof child === "object" && child !== null && !Array.isArray(child),
  );
}

interface Aggregated {
  location: string;
  sizeBytes: number;
  count: number;
}

function aggregate(
  node: MemrayNode,
  parentLabel: string | undefined,
  depth: number,
  byLocation: Map<string, Aggregated>,
  visited: Set<object>,
): number {
  if (visited.has(node as unknown as object)) {
    return 0;
  }
  visited.add(node as unknown as object);
  const label = nodeLabel(node) ?? parentLabel;
  const children = nodeChildren(node);
  let total = 0;
  for (const child of children) {
    total += aggregate(child, label, depth + 1, byLocation, visited);
  }
  // Parent nodes carry aggregated child values; only leaf nodes
  // contribute their own bytes so totals are not double counted.
  if (children.length === 0) {
    const sizeBytes = nodeValue(node) ?? 0;
    total += sizeBytes;
    if (sizeBytes > 0) {
      const location = label ?? "unknown";
      const existing = byLocation.get(location);
      if (existing === undefined) {
        byLocation.set(location, {
          location,
          sizeBytes,
          count: typeof node.count === "number" && Number.isFinite(node.count) ? node.count : 1,
        });
      } else {
        existing.sizeBytes += sizeBytes;
        existing.count +=
          typeof node.count === "number" && Number.isFinite(node.count) ? node.count : 1;
      }
    }
  }
  return total;
}

/** Parse a memray flamegraph JSON document into a MemoryProfile */
export function parseMemrayJson(
  text: string,
  options: { file?: string } = {},
): MemoryProfile {
  const source = options.file ?? "memray JSON";
  const trimmed = text.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} is empty`,
      ["Run memray flamegraph --json on the memray binary capture first."],
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Failed to parse ${source} as JSON`,
      ["memray JSON shape varies across releases; inspect the raw artifact."],
      { cause: error },
    );
  }

  let roots: unknown[];
  if (Array.isArray(parsed)) {
    roots = parsed;
  } else {
    const record = asRecord(parsed);
    if (record === undefined) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        `Unsupported memray JSON shape in ${source}`,
        ["Expected a node array or an object holding one."],
      );
    }
    const containerKey = NODE_KEYS.find((key) => Array.isArray(record[key]));
    if (containerKey === undefined) {
      // Single root node
      roots = [parsed];
    } else {
      roots = record[containerKey] as unknown[];
    }
  }

  const byLocation = new Map<string, Aggregated>();
  let peakBytes = 0;
  const visited = new Set<object>();
  for (const root of roots) {
    if (typeof root !== "object" || root === null) {
      continue;
    }
    const sum = aggregate(root as MemrayNode, undefined, 0, byLocation, visited);
    peakBytes = Math.max(peakBytes, sum);
  }

  const topAllocs = [...byLocation.values()]
    .sort((a, b) => b.sizeBytes - a.sizeBytes)
    .slice(0, 50);
  if (topAllocs.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No allocation nodes found in ${source}`,
      [
        "Check that the memray capture recorded allocations.",
        "memray JSON shape varies across releases; keep the raw artifact for inspection.",
      ],
    );
  }

  const totalBytes = topAllocs.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  return {
    tool: "memray",
    peakBytes: peakBytes > 0 ? peakBytes : totalBytes,
    topAllocs,
    timeline: [],
  };
}
