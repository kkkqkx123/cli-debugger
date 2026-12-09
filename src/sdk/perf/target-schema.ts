/**
 * Zod schemas for perf target inputs
 *
 * Mirrors the accepted target shapes in `target.ts`. Parsing is additive:
 * `normalizePerfTargetInput` returns a tagged result and callers fall back to
 * the legacy heuristics when nothing matches (compat mode).
 */

import { z } from "zod";
import type { PerfTarget, PerfTargetHint } from "../../perf/types/index.js";

const RUNTIMES = [
  "jvm",
  "go",
  "python",
  "js",
  "rust",
  "dotnet",
  "ruby",
  "php",
  "native",
  "unknown",
] as const;

export const runtimeSchema = z.enum(RUNTIMES);

/** A fully resolved target (pid + runtime + source) */
export const resolvedTargetSchema = z
  .object({
    pid: z.number().int().positive(),
    runtime: runtimeSchema,
    source: z.string().min(1),
  })
  .loose();

/** PID input */
export const pidInputSchema = z
  .object({
    pid: z.number().int().positive(),
    runtime: runtimeSchema.optional(),
    sessionId: z.string().optional(),
  })
  .loose();

/** Port input */
export const portInputSchema = z
  .object({
    port: z.number().int().positive(),
    host: z.string().optional(),
    runtime: runtimeSchema.optional(),
    sessionId: z.string().optional(),
  })
  .loose();

/** Name input */
export const nameInputSchema = z
  .object({
    name: z.string().min(1),
    runtime: runtimeSchema.optional(),
    sessionId: z.string().optional(),
  })
  .loose();

/** Endpoint input */
export const endpointInputSchema = z
  .object({
    endpoint: z.string().min(1),
    runtime: runtimeSchema.optional(),
    sessionId: z.string().optional(),
  })
  .loose();

/** JMX input */
export const jmxInputSchema = z
  .object({
    jmxEndpoint: z.string().min(1),
    host: z.string().optional(),
    runtime: runtimeSchema.optional(),
    sessionId: z.string().optional(),
  })
  .loose();

/** Protocol hint */
export const hintSchema = z
  .object({
    launchPid: z.number().optional(),
    cdpPort: z.number().optional(),
    pprofEndpoint: z.string().optional(),
    jmxEndpoint: z.string().optional(),
    dotnetMonitorEndpoint: z.string().optional(),
  })
  .loose();

/** Tagged normalization result */
export type NormalizedTargetInput =
  | { kind: "resolved"; value: PerfTarget }
  | { kind: "hint"; value: PerfTargetHint }
  | { kind: "pid"; value: Record<string, unknown> }
  | { kind: "port"; value: Record<string, unknown> }
  | { kind: "name"; value: Record<string, unknown> }
  | { kind: "endpoint"; value: Record<string, unknown> }
  | { kind: "jmx"; value: Record<string, unknown> };

function isHintShape(value: object): boolean {
  const record = value as Record<string, unknown>;
  return (
    record["launchPid"] !== undefined ||
    record["cdpPort"] !== undefined ||
    record["pprofEndpoint"] !== undefined ||
    record["jmxEndpoint"] !== undefined ||
    record["dotnetMonitorEndpoint"] !== undefined
  );
}

/**
 * Normalize an object-shaped target input via schema.
 *
 * Ordering mirrors the legacy parser: resolved -> hint (only when no pid /
 * port / endpoint / name is present) -> pid -> port -> endpoint -> jmx -> name.
 * Returns undefined when the value does not match any schema (compat mode).
 */
export function normalizePerfTargetInput(value: unknown): NormalizedTargetInput | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const resolved = resolvedTargetSchema.safeParse(value);
  if (resolved.success) {
    return { kind: "resolved", value: resolved.data as unknown as PerfTarget };
  }
  const pid = pidInputSchema.safeParse(value);
  if (pid.success) {
    return { kind: "pid", value: pid.data as Record<string, unknown> };
  }
  const port = portInputSchema.safeParse(value);
  if (port.success) {
    return { kind: "port", value: port.data as Record<string, unknown> };
  }
  const endpoint = endpointInputSchema.safeParse(value);
  if (endpoint.success) {
    return { kind: "endpoint", value: endpoint.data as Record<string, unknown> };
  }
  if (!isHintShape(value)) {
    const jmx = jmxInputSchema.safeParse(value);
    if (jmx.success) {
      return { kind: "jmx", value: jmx.data as Record<string, unknown> };
    }
  }
  const name = nameInputSchema.safeParse(value);
  if (name.success) {
    return { kind: "name", value: name.data as Record<string, unknown> };
  }
  if (isHintShape(value)) {
    const hint = hintSchema.safeParse(value);
    if (hint.success) {
      return { kind: "hint", value: value as PerfTargetHint };
    }
  }
  return undefined;
}
