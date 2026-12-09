/**
 * SDK perf target input
 *
 * Normalizes the many ways a programming user can point at a process:
 * PID numbers, names, endpoint strings, explicit objects, resolved targets
 * and protocol hints. Resolution itself stays in TargetResolver.
 */

import { TargetResolver } from "../../perf/target/index.js";
import type { ResolveTargetInput } from "../../perf/target/resolver.js";
import { normalizePerfTargetInput } from "./target-schema.js";
import { DaemonCommandRunner } from "../../perf/runners/daemon-runner.js";
import type { PerfIpcClient } from "../../perf/runners/daemon-runner.js";
import { SshCommandRunner, parseSshEndpoint } from "../../perf/runners/ssh-runner.js";
import type { ExternalCommandRunner } from "../../perf/runners/runner.js";
import { PerfError, PerfErrorCode } from "../../perf/errors.js";
import type { PerfRuntime, PerfTarget, PerfTargetHint } from "../../perf/types/index.js";

/** PID object form */
export interface PidTargetInput {
  pid: number;
  runtime?: PerfRuntime;
  sessionId?: string;
}

/** Port object form */
export interface PortTargetInput {
  port: number;
  host?: string;
  runtime?: PerfRuntime;
  sessionId?: string;
}

/** Name object form */
export interface NameTargetInput {
  name: string;
  runtime?: PerfRuntime;
  sessionId?: string;
}

/** Endpoint object form */
export interface EndpointTargetInput {
  endpoint: string;
  runtime?: PerfRuntime;
  sessionId?: string;
}

/** JMX object form */
export interface JmxTargetInput {
  jmxEndpoint: string;
  host?: string;
  runtime?: PerfRuntime;
  sessionId?: string;
}

/** Every target shape accepted by the SDK perf client */
export type PerfTargetInput =
  | PerfTarget
  | PerfTargetHint
  | number
  | string
  | PidTargetInput
  | PortTargetInput
  | NameTargetInput
  | EndpointTargetInput
  | JmxTargetInput;

/** Options for resolvePerfTarget */
export interface ResolvePerfTargetOptions {
  resolver?: TargetResolver;
  sessionId?: string;
  runtime?: PerfRuntime;
}

/** True when the value is already a resolved target */
export function isPerfTarget(value: unknown): value is PerfTarget {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["pid"] === "number" &&
    typeof candidate["runtime"] === "string" &&
    typeof candidate["source"] === "string"
  );
}

function isHint(value: object): value is PerfTargetHint {
  const candidate = value as Record<string, unknown>;
  return (
    candidate["launchPid"] !== undefined ||
    candidate["cdpPort"] !== undefined ||
    candidate["pprofEndpoint"] !== undefined ||
    candidate["jmxEndpoint"] !== undefined ||
    candidate["dotnetMonitorEndpoint"] !== undefined
  );
}

function looksLikeEndpoint(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.includes("://") ||
    trimmed.startsWith("service:jmx:") ||
    trimmed.startsWith("jstatd://") ||
    /^\d+@[^:/]+(?::\d+)?$/.test(trimmed)
  );
}

function withExtras(
  input: ResolveTargetInput,
  options: ResolvePerfTargetOptions,
): ResolveTargetInput {
  return {
    ...input,
    ...(options.runtime === undefined && input.runtime === undefined
      ? {}
      : { runtime: input.runtime ?? options.runtime }),
    ...(options.sessionId === undefined && input.sessionId === undefined
      ? {}
      : { sessionId: input.sessionId ?? options.sessionId }),
  };
}

/**
 * Resolve any SDK target input to a PerfTarget.
 */
export async function resolvePerfTarget(
  input: PerfTargetInput,
  options: ResolvePerfTargetOptions = {},
): Promise<PerfTarget> {
  const resolver = options.resolver ?? new TargetResolver();
  if (typeof input === "number") {
    return resolver.resolve(
      withExtras({ pid: input }, options),
    );
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "Performance target input cannot be empty",
        ["Pass a PID, process name or endpoint URL."],
      );
    }
    if (looksLikeEndpoint(trimmed)) {
      return resolver.resolve(withExtras({ endpoint: trimmed }, options));
    }
    return resolver.resolve(withExtras({ name: trimmed }, options));
  }
  if (isPerfTarget(input)) {
    return input;
  }
  const normalized = normalizePerfTargetInput(input);
  if (normalized !== undefined) {
    if (normalized.kind === "resolved") {
      return normalized.value;
    }
    if (normalized.kind === "hint") {
      return resolver.resolveFromHint(normalized.value, {
        ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      });
    }
    return resolver.resolve(withExtras(normalized.value as ResolveTargetInput, options));
  }
  const record = input as Record<string, unknown>;
  if (typeof record["pid"] === "number") {
    return resolver.resolve(
      withExtras(
        {
          pid: record["pid"] as number,
          ...(typeof record["runtime"] === "string"
            ? { runtime: record["runtime"] as PerfRuntime }
            : {}),
          ...(typeof record["sessionId"] === "string"
            ? { sessionId: record["sessionId"] as string }
            : {}),
        },
        options,
      ),
    );
  }
  if (typeof record["port"] === "number") {
    return resolver.resolve(
      withExtras(
        {
          port: record["port"] as number,
          ...(typeof record["host"] === "string" ? { host: record["host"] as string } : {}),
          ...(typeof record["runtime"] === "string"
            ? { runtime: record["runtime"] as PerfRuntime }
            : {}),
          ...(typeof record["sessionId"] === "string"
            ? { sessionId: record["sessionId"] as string }
            : {}),
        },
        options,
      ),
    );
  }
  if (typeof record["endpoint"] === "string") {
    return resolver.resolve(
      withExtras(
        {
          endpoint: record["endpoint"] as string,
          ...(typeof record["runtime"] === "string"
            ? { runtime: record["runtime"] as PerfRuntime }
            : {}),
          ...(typeof record["sessionId"] === "string"
            ? { sessionId: record["sessionId"] as string }
            : {}),
        },
        options,
      ),
    );
  }
  if (typeof record["jmxEndpoint"] === "string" && !isHint(input)) {
    return resolver.resolve(
      withExtras(
        {
          jmxEndpoint: record["jmxEndpoint"] as string,
          ...(typeof record["host"] === "string" ? { host: record["host"] as string } : {}),
          ...(typeof record["runtime"] === "string"
            ? { runtime: record["runtime"] as PerfRuntime }
            : {}),
          ...(typeof record["sessionId"] === "string"
            ? { sessionId: record["sessionId"] as string }
            : {}),
        },
        options,
      ),
    );
  }
  if (typeof record["name"] === "string") {
    return resolver.resolve(
      withExtras(
        {
          name: record["name"] as string,
          ...(typeof record["runtime"] === "string"
            ? { runtime: record["runtime"] as PerfRuntime }
            : {}),
          ...(typeof record["sessionId"] === "string"
            ? { sessionId: record["sessionId"] as string }
            : {}),
        },
        options,
      ),
    );
  }
  return resolver.resolveFromHint(input as PerfTargetHint, {
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  });
}

/**
 * Select an external command runner for a resolved target.
 * SSH endpoints use SSH execution, a daemon client uses daemon execution,
 * everything else runs locally and needs no runner override.
 */
export function runnerForTarget(
  target: PerfTarget,
  daemonClient?: PerfIpcClient,
): ExternalCommandRunner | undefined {
  const sshEndpoint = target.sshEndpoint;
  if (typeof sshEndpoint === "string" && sshEndpoint !== "") {
    return new SshCommandRunner(parseSshEndpoint(sshEndpoint));
  }
  if (daemonClient !== undefined) {
    return new DaemonCommandRunner(daemonClient);
  }
  return undefined;
}
