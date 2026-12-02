/**
 * V8 .cpuprofile JSON parser
 *
 * Converts the call-tree JSON produced by `node --cpu-prof` or CDP
 * `Profiler.stop` into a flat node list plus folded stacks for flame
 * graphs. Each sample resolves to a stack by walking parent links.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { NodeCpuProfile } from "../../types/index.js";

interface RawCallFrame {
  functionName?: string;
  url?: string;
  lineNumber?: number;
}

interface RawNode {
  id?: number;
  callFrame?: RawCallFrame;
  hitCount?: number;
  children?: number[];
}

interface RawCpuProfile {
  nodes?: RawNode[];
  samples?: number[];
  timeDeltas?: number[];
  startTime?: number;
  endTime?: number;
}

function displayName(
  functionName: string,
  url: string,
  lineNumber: number,
): string {
  const fn = functionName === "" ? "(anonymous)" : functionName;
  if (url === "") {
    return fn;
  }
  return `${fn} ${url}:${lineNumber}`;
}

/** Parse .cpuprofile JSON text */
export function parseNodeCpuProfile(content: string): NodeCpuProfile {
  let raw: RawCpuProfile;
  try {
    raw = JSON.parse(content) as RawCpuProfile;
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse cpuprofile JSON: invalid JSON",
      ["Check that the .cpuprofile file was written completely."],
      { cause: error },
    );
  }
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse cpuprofile JSON: no nodes found",
      ["Check that the .cpuprofile file was written completely."],
    );
  }
  const nodes = raw.nodes.map((node, index) => {
    const id =
      typeof node.id === "number" && Number.isInteger(node.id)
        ? node.id
        : index + 1;
    return {
      id,
      functionName: node.callFrame?.functionName ?? "(unknown)",
      url: node.callFrame?.url ?? "",
      lineNumber: node.callFrame?.lineNumber ?? -1,
      hitCount: typeof node.hitCount === "number" ? node.hitCount : 0,
      children: Array.isArray(node.children)
        ? node.children.filter(
            (child): child is number =>
              typeof child === "number" && Number.isInteger(child),
          )
        : [],
    };
  });
  const byId = new Map<number, (typeof nodes)[number]>();
  for (const node of nodes) {
    byId.set(node.id, node);
  }
  const parentOf = new Map<number, number>();
  for (const node of nodes) {
    for (const child of node.children) {
      if (!parentOf.has(child)) {
        parentOf.set(child, node.id);
      }
    }
  }
  const samples = Array.isArray(raw.samples)
    ? raw.samples.filter(
        (sample): sample is number => typeof sample === "number",
      )
    : [];
  const timeDeltas = Array.isArray(raw.timeDeltas)
    ? raw.timeDeltas.filter(
        (delta): delta is number => typeof delta === "number",
      )
    : [];

  const folded = new Map<string, number>();
  for (const sampleId of samples) {
    const stack: string[] = [];
    let current: number | undefined = sampleId;
    const seen = new Set<number>();
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      const node = byId.get(current);
      if (node === undefined) {
        break;
      }
      stack.unshift(displayName(node.functionName, node.url, node.lineNumber));
      current = parentOf.get(current);
    }
    if (stack.length > 0) {
      const key = stack.join(";");
      folded.set(key, (folded.get(key) ?? 0) + 1);
    }
  }
  const foldedStacks = [...folded.entries()].map(
    ([stack, count]) => `${stack} ${count}`,
  );
  return {
    nodes,
    samples,
    timeDeltas,
    ...(typeof raw.startTime === "number" ? { startTime: raw.startTime } : {}),
    ...(typeof raw.endTime === "number" ? { endTime: raw.endTime } : {}),
    foldedStacks,
  };
}

/** Aggregate folded stacks into hotspot percentages */
export function nodeHotSpots(profile: NodeCpuProfile): Array<{
  symbol: string;
  percentage: number;
}> {
  const total = profile.samples.length;
  if (total === 0) {
    return [];
  }
  const counts = new Map<string, number>();
  for (const line of profile.foldedStacks) {
    const separator = line.lastIndexOf(" ");
    if (separator === -1) {
      continue;
    }
    const stack = line.slice(0, separator);
    const count = Number.parseInt(line.slice(separator + 1), 10);
    if (Number.isNaN(count)) {
      continue;
    }
    const leaf = stack.split(";").pop() ?? stack;
    counts.set(leaf, (counts.get(leaf) ?? 0) + count);
  }
  return [...counts.entries()]
    .map(([symbol, count]) => ({
      symbol,
      percentage: (count / total) * 100,
    }))
    .sort((a, b) => b.percentage - a.percentage);
}
