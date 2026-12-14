/**
 * Daemon-backed command runner
 *
 * Executes perf tools on the daemon host so targets that live in another
 * process namespace or on another machine are analysed in place.
 */

import path from "node:path";
import type {
  AsyncCommandHandle,
  CommandRunOptions,
  ExternalCommandRunner,
} from "./runner.js";
import type { CommandResult, Degradation, PerfTarget } from "../types/index.js";
import type { TimelinePoint } from "../diagnostics/diagnose.js";
import type {
  PerfWatchExecutor,
  PerfWatchOptions,
  PerfWatchResult,
  WatchAlert,
} from "../observe/watch.js";

/** Minimal IPC client contract used by the runner */
export interface PerfIpcClient {
  request(command: string, params?: Record<string, unknown>): Promise<unknown>;
}

/** One sequenced timeline point returned by the daemon watch poll */
export interface DaemonWatchEntry {
  seq: number;
  point: TimelinePoint;
}

/** Poll payload returned by the daemon watch commands */
export interface DaemonWatchPollResult {
  points: DaemonWatchEntry[];
  alerts: WatchAlert[];
  degradations: Degradation[];
  done: boolean;
  cancelled: boolean;
  reason: string;
}

/** Merge polled entries: drop duplicates, sort by sequence */
export function deduplicateWatchEntries(
  entries: DaemonWatchEntry[],
  seen: Set<number>,
): DaemonWatchEntry[] {
  const emitted = new Set<number>();
  const fresh: DaemonWatchEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.seq) || emitted.has(entry.seq)) {
      continue;
    }
    emitted.add(entry.seq);
    fresh.push(entry);
  }
  fresh.sort((a, b) => a.seq - b.seq);
  return fresh;
}

function watchDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal !== undefined) {
      if (signal.aborted) {
        clearTimeout(timer);
        resolve();
        return;
      }
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    }
  });
}

/** Command runner that proxies execution to the daemon */
export class DaemonCommandRunner implements ExternalCommandRunner, PerfWatchExecutor {
  private readonly client: PerfIpcClient;
  private readonly command: string;

  constructor(client: PerfIpcClient, command = "perfRun") {
    this.client = client;
    this.command = command;
  }

  async run(
    executable: string,
    args: string[],
    options: CommandRunOptions = {},
  ): Promise<CommandResult> {
    const result = await this.client.request(this.command, {
      tool: path.basename(executable),
      args,
      options: {
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
        ...(options.maxOutputBytes === undefined
          ? {}
          : { maxOutputBytes: options.maxOutputBytes }),
        ...(options.rawArgs === undefined ? {} : { rawArgs: options.rawArgs }),
        ...(options.allowDestructive === undefined
          ? {}
          : { allowDestructive: options.allowDestructive }),
      },
    });
    return result as CommandResult;
  }

  async runAsync(
    executable: string,
    args: string[],
    options: CommandRunOptions = {},
  ): Promise<AsyncCommandHandle> {
    let cancelled = false;
    const pending = this.run(executable, args, options);
    return {
      cancel: async (): Promise<void> => {
        cancelled = true;
      },
      wait: async (): Promise<CommandResult> => {
        const result = await pending;
        if (cancelled) {
          return { ...result, exitCode: 130 };
        }
        return result;
      },
    };
  }

  /** Continuous sampling on the daemon host with streaming point callback */
  async watch(
    target: PerfTarget,
    options: PerfWatchOptions = {},
  ): Promise<PerfWatchResult> {
    const signals = options.signals ?? ["cpu", "rss", "threads"];
    const intervalMs = options.intervalMs ?? 1000;
    const durationMs = options.durationMs ?? 60_000;
    const maxPoints = options.maxPoints ?? 10_000;
    const alerts = options.alerts ?? [];
    const started = (await this.client.request("perfWatchStart", {
      target,
      signals,
      intervalMs,
      durationMs,
      maxPoints,
      alerts,
      ...(options.config === undefined ? {} : { config: options.config }),
    })) as { watchId?: string };
    const watchId = started.watchId;
    if (typeof watchId !== "string" || watchId === "") {
      throw new Error("Daemon watch start did not return a watch id");
    }
    const seen = new Set<number>();
    const points: TimelinePoint[] = [];
    const alertByKey = new Map<string, WatchAlert>();
    let degradations: Degradation[] = [];
    let cancelled!: boolean;
    let reason!: string;
    let lastSeq = 0;
    const pollInterval = Math.max(intervalMs, 500);
    try {
      for (;;) {
        if (options.signal?.aborted === true) {
          try {
            await this.client.request("perfWatchStop", { watchId });
          } catch {
            // Best effort: server timeout still ends the sampling
          }
          cancelled = true;
          reason = "cancelled";
          break;
        }
        const polled = (await this.client.request("perfWatchPoll", {
          watchId,
          afterSeq: lastSeq,
        })) as Partial<DaemonWatchPollResult>;
        const entries = Array.isArray(polled.points) ? polled.points : [];
        for (const entry of deduplicateWatchEntries(entries, seen)) {
          seen.add(entry.seq);
          if (entry.seq > lastSeq) {
            lastSeq = entry.seq;
          }
          points.push(entry.point);
          options.onPoint?.(entry.point);
        }
        for (const alert of Array.isArray(polled.alerts) ? polled.alerts : []) {
          const key = `${alert.expression}|${String(alert.at)}|${String(alert.value)}`;
          if (!alertByKey.has(key)) {
            alertByKey.set(key, alert);
          }
        }
        if (Array.isArray(polled.degradations)) {
          degradations = polled.degradations;
        }
        if (polled.done === true) {
          cancelled = polled.cancelled === true;
          reason =
            typeof polled.reason === "string" && polled.reason !== ""
              ? polled.reason
              : cancelled
                ? "cancelled"
                : "completed";
          break;
        }
        await watchDelay(pollInterval, options.signal);
      }
    } finally {
      try {
        await this.client.request("perfWatchStop", { watchId });
      } catch {
        // Stop is idempotent; ignore cleanup failures
      }
    }
    return {
      points,
      alerts: [...alertByKey.values()],
      degradations,
      cancelled,
      reason,
      execution: "daemon",
    };
  }

  /** Resolve a target on the daemon host */
  async resolveTarget(
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.client.request("perfResolveTarget", params);
  }

  /** Pull a remote artifact (hprof / jfr / pprof / perf.data) by path */
  async pullArtifact(remotePath: string, maxBytes = 32 * 1024 * 1024): Promise<{ path: string; bytes: number; base64: string }> {
    const result = (await this.client.request("perfArtifact", {
      path: remotePath,
      maxBytes,
    })) as { path: string; bytes: number; base64: string };
    return result;
  }

  async readFile(remotePath: string): Promise<Buffer> {
    const artifact = await this.pullArtifact(remotePath);
    return Buffer.from(artifact.base64, "base64");
  }
}

/** Check whether a value looks like a daemon IPC client */
export function isPerfIpcClient(value: unknown): value is PerfIpcClient {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PerfIpcClient).request === "function"
  );
}
