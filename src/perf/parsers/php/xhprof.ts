/**
 * XHProf / Tideways JSON parser
 *
 * XHProf stores call edges as "parent==>child" keys carrying call count
 * (ct) and wall time (wt, microseconds). Edges are mapped to CallProfile.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { CallProfile } from "../../types/index.js";

interface XhprofEdge {
  ct?: number;
  wt?: number;
}

interface XhprofDocument {
  profile?: Record<string, XhprofEdge>;
}

/** Parse an XHProf JSON document into a CallProfile */
export function parseXhprof(input: string | XhprofDocument): CallProfile {
  let document: XhprofDocument;
  if (typeof input === "string") {
    try {
      document = JSON.parse(input) as XhprofDocument;
    } catch (error) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "Failed to parse XHProf JSON",
        ["Export the XHProf / Tideways profile as JSON."],
        { cause: error },
      );
    }
  } else {
    document = input;
  }

  const profile = document.profile ?? {};
  const aggregated = new Map<string, { inclusiveMs: number; calls: number }>();
  for (const [key, edge] of Object.entries(profile)) {
    const name = key.includes("==>") ? (key.split("==>").pop() ?? key) : key;
    const existing = aggregated.get(name) ?? { inclusiveMs: 0, calls: 0 };
    existing.inclusiveMs += (edge.wt ?? 0) / 1000;
    existing.calls += edge.ct ?? 0;
    aggregated.set(name, existing);
  }

  if (aggregated.size === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "XHProf profile contains no functions",
      ["Check that the profiler collected data during the run."],
    );
  }

  const functions = [...aggregated.entries()]
    .map(([name, value]) => ({
      function: name,
      inclusiveMs: value.inclusiveMs,
      selfMs: 0,
      calls: value.calls,
    }))
    .sort((a, b) => b.inclusiveMs - a.inclusiveMs)
    .slice(0, 100);
  return { tool: "xhprof", functions };
}
