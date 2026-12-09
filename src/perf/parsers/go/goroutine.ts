/**
 * Go goroutine dump parser (net/http/pprof debug=1/2 text format)
 *
 * Parses `GET /debug/pprof/goroutine?debug=1` output: a header line
 * `goroutine profile: total N` followed by blank-separated blocks. The
 * first line of each block lists the trace PCs, subsequent `#` lines carry
 * `function+offset  file:line` frames. The legacy `goroutine X [state]:`
 * header format is accepted as well.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { GoroutineDump, GoroutineEntry } from "../../types/index.js";

const TOTAL_PATTERN = /goroutine profile:\s*total\s+(\d+)/i;
const LEGACY_HEADER = /^goroutine\s+(\d+)\s+\[([^\]]+)\]/;
const FRAME_PATTERN = /^#\s*\S+\s+(.+?)\s*(\+\S+)?\s+(.+:\d+)\s*$/;

function parseFrameLine(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed === "") {
    return null;
  }
  const withLocation = FRAME_PATTERN.exec(trimmed);
  if (withLocation?.[1] !== undefined && withLocation?.[3] !== undefined) {
    return `${withLocation[1].trim()} ${withLocation[3].trim()}`;
  }
  if (trimmed.startsWith("#")) {
    return trimmed.replace(/^#\s*\S+\s+/, "").trim() || null;
  }
  return trimmed;
}

/** Parse goroutine text dump into structured entries */
export function parseGoroutineDump(output: string): GoroutineDump {
  const totalMatch = TOTAL_PATTERN.exec(output);
  const expectedTotal =
    totalMatch?.[1] === undefined
      ? undefined
      : Number.parseInt(totalMatch[1], 10);
  const goroutines: GoroutineEntry[] = [];
  let pending: { id: number; state: string; stack: string[]; pcs: string[] } | null = null;

  const flush = (): void => {
    if (pending !== null && (pending.stack.length > 0 || pending.pcs.length > 0)) {
      goroutines.push({
        id: pending.id,
        state: pending.state,
        stack:
          pending.stack.length > 0
            ? [...pending.stack]
            : pending.pcs.map((pc) => `PC ${pc}`),
      });
    }
    pending = null;
  };

  for (const rawLine of output.split("\n")) {
    const trimmed = rawLine.trim();
    if (
      trimmed === "" ||
      trimmed.startsWith("goroutine profile:") ||
      trimmed.startsWith("heap profile:")
    ) {
      flush();
      continue;
    }
    const legacy = LEGACY_HEADER.exec(trimmed);
    if (legacy !== null) {
      flush();
      const id = Number.parseInt(legacy[1] ?? "", 10);
      pending = {
        id: Number.isNaN(id) ? goroutines.length : id,
        state: (legacy[2] ?? "unknown").trim(),
        stack: [],
        pcs: [],
      };
      continue;
    }
    const pcsMatch = /^(\d+) @\s+(.+)$/.exec(trimmed);
    if (pcsMatch !== null) {
      flush();
      pending = {
        id: goroutines.length,
        state: "running",
        stack: [],
        pcs: (pcsMatch[2] ?? "").trim().split(/\s+/).filter((pc) => pc !== ""),
      };
      continue;
    }
    if (pending === null) {
      continue;
    }
    const frame = parseFrameLine(trimmed);
    if (frame !== null) {
      pending.stack.push(frame);
    }
  }
  flush();

  if (goroutines.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse goroutine dump: no goroutine blocks found",
      [
        "Check that net/http/pprof is enabled on the target.",
        "Fetch /debug/pprof/goroutine?debug=1 manually to inspect the output.",
      ],
    );
  }
  return {
    goroutines,
    total:
      expectedTotal !== undefined && !Number.isNaN(expectedTotal)
        ? expectedTotal
        : goroutines.length,
    timestamp: new Date(),
  };
}
