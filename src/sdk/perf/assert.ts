/**
 * SDK perf assert
 *
 * Timeout-based checks over live targets and collected reports.
 */

import type { PerfClient } from "./client.js";
import type { GateMetricName } from "../../perf/gate/index.js";
import { evaluateGate, parseThreshold } from "../../perf/gate/index.js";

/** Options for perf assertions */
export interface PerfAssertOptions {
  timeoutMs?: number;
  /** @deprecated Use `timeoutMs`. Milliseconds; kept for backward compatibility. */
  timeout?: number;
  pollInterval?: number;
}

/** Error thrown when a perf assertion fails */
export class PerfAssertionError extends Error {
  constructor(
    message: string,
    public readonly detail: { expected: unknown; actual: unknown; name?: string },
  ) {
    super(message);
    this.name = "PerfAssertionError";
  }
}

/** Type of the perf assert module */
export type PerfAssertModule = ReturnType<typeof createPerfAssert>;

/**
 * Create a perf assert module bound to a PerfClient.
 */
export function createPerfAssert(client: PerfClient) {
  const engine = new PerfAssertEngine(client);
  return {
    /** Assert a gate comparison passes for the given threshold expressions */
    async gate(
      baseline: unknown,
      current: unknown,
      thresholds: Partial<Record<GateMetricName, string>>,
      ids?: { baselineRunId?: string; currentRunId?: string },
    ): Promise<void> {
      return engine.gate(baseline, current, thresholds, ids);
    },
    /** Assert CPU stays below a percentage within the timeout */
    async cpuBelow(
      target: Parameters<PerfClient["resolve"]>[0],
      limitPct: number,
      options?: PerfAssertOptions,
    ): Promise<void> {
      return engine.cpuBelow(target, limitPct, options);
    },
    /** Assert no deadlock is observed within the timeout */
    async noDeadlock(
      target: Parameters<PerfClient["resolve"]>[0],
      options?: PerfAssertOptions,
    ): Promise<void> {
      return engine.noDeadlock(target, options);
    },
    /** Assert heap growth between two samples stays within a byte budget */
    async heapGrowth(
      target: Parameters<PerfClient["resolve"]>[0],
      maxDeltaBytes: number,
      options?: PerfAssertOptions,
    ): Promise<void> {
      return engine.heapGrowth(target, maxDeltaBytes, options);
    },
  } as const;
}

/** Polling engine behind the perf assert module */
class PerfAssertEngine {
  constructor(private readonly client: PerfClient) {}

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async gate(
    baseline: unknown,
    current: unknown,
    thresholds: Partial<Record<GateMetricName, string>>,
    ids?: { baselineRunId?: string; currentRunId?: string },
  ): Promise<void> {
    const parsed = Object.entries(thresholds).map(([metric, expression]) =>
      parseThreshold(metric as GateMetricName, expression as string),
    );
    const result = evaluateGate(baseline, current, parsed, {
      baselineRunId: ids?.baselineRunId ?? "baseline",
      currentRunId: ids?.currentRunId ?? "current",
    });
    if (!result.pass) {
      throw new PerfAssertionError("Performance gate failed", {
        expected: "no violations",
        actual: result.violations.map((entry) => entry.message),
      });
    }
  }

  async cpuBelow(
    target: Parameters<PerfClient["resolve"]>[0],
    limitPct: number,
    options: PerfAssertOptions = {},
  ): Promise<void> {
    const timeout = options.timeoutMs ?? options.timeout ?? 30_000;
    const pollInterval = options.pollInterval ?? 1_000;
    const deadline = Date.now() + timeout;
    let last = 0;
    while (Date.now() < deadline) {
      const resolved = await this.client.resolve(target);
      const snapshot = await this.client.analyzer.system.snapshot(resolved);
      last = snapshot.cpuPercent;
      if (last <= limitPct) {
        return;
      }
      await this.delay(pollInterval);
    }
    throw new PerfAssertionError(`Expected CPU below ${limitPct}%, got ${last}%`, {
      expected: limitPct,
      actual: last,
    });
  }

  async noDeadlock(
    target: Parameters<PerfClient["resolve"]>[0],
    options: PerfAssertOptions = {},
  ): Promise<void> {
    const timeout = options.timeoutMs ?? options.timeout ?? 30_000;
    const pollInterval = options.pollInterval ?? 2_000;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const resolved = await this.client.resolve(target);
      const dump = await this.client.analyzer.threads.dump(resolved);
      const deadlocks = dump.deadlocks ?? [];
      if (deadlocks.length === 0) {
        return;
      }
      await this.delay(pollInterval);
    }
    const resolved = await this.client.resolve(target);
    const dump = await this.client.analyzer.threads.dump(resolved);
    throw new PerfAssertionError("Expected no deadlock, but one was observed", {
      expected: [],
      actual: dump.deadlocks ?? [],
    });
  }

  async heapGrowth(
    target: Parameters<PerfClient["resolve"]>[0],
    maxDeltaBytes: number,
    options: PerfAssertOptions = {},
  ): Promise<void> {
    const timeout = options.timeoutMs ?? options.timeout ?? 60_000;
    const pollInterval = options.pollInterval ?? 5_000;
    const deadline = Date.now() + timeout;
    const first = await this.client.analyzer.heap.summary(await this.client.resolve(target));
    while (Date.now() < deadline) {
      await this.delay(pollInterval);
      const current = await this.client.analyzer.heap.summary(await this.client.resolve(target));
      const delta = current.heapUsage.used - first.heapUsage.used;
      if (delta <= maxDeltaBytes) {
        return;
      }
    }
    const current = await this.client.analyzer.heap.summary(await this.client.resolve(target));
    throw new PerfAssertionError(
      `Expected heap growth below ${maxDeltaBytes} bytes, got ${current.heapUsage.used - first.heapUsage.used}`,
      { expected: maxDeltaBytes, actual: current.heapUsage.used - first.heapUsage.used },
    );
  }
}
