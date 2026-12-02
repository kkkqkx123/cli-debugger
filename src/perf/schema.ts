/**
 * Perf result schema and envelope
 *
 * New perf commands return a stable envelope so that scripts and AI agents
 * can pin a schema version while legacy commands keep their original JSON.
 */

import { randomUUID } from "node:crypto";
import type { Degradation, PerfTarget } from "./types/index.js";

/** Current perf result schema version */
export const PERF_SCHEMA_VERSION = 1;

/** Stable envelope wrapping a perf command result */
export interface PerfResultEnvelope<T> {
  schemaVersion: number;
  kind: string;
  runId: string;
  createdAt: string;
  target?: PerfTarget;
  result: T;
  degradations: Degradation[];
}

/** Create a short, sortable run identifier */
export function createRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const suffix = randomUUID().slice(0, 8);
  return `run-${stamp}-${suffix}`;
}

/** Wrap a result in the versioned envelope */
export function wrapPerfResult<T>(
  kind: string,
  result: T,
  options: {
    target?: PerfTarget;
    degradations?: Degradation[];
    runId?: string;
    now?: Date;
  } = {},
): PerfResultEnvelope<T> {
  const now = options.now ?? new Date();
  const envelope: PerfResultEnvelope<T> = {
    schemaVersion: PERF_SCHEMA_VERSION,
    kind,
    runId: options.runId ?? createRunId(now),
    createdAt: now.toISOString(),
    result,
    degradations: options.degradations ?? [],
  };
  if (options.target !== undefined) {
    envelope.target = options.target;
  }
  return envelope;
}

/** Extract degradations from a result object when it exposes them */
export function degradationsOf(value: unknown): Degradation[] {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  const candidates = (value as { degradations?: unknown }).degradations;
  if (!Array.isArray(candidates)) {
    return [];
  }
  return candidates.filter(
    (entry): entry is Degradation =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as Degradation).capability === "string" &&
      typeof (entry as Degradation).reason === "string",
  );
}
