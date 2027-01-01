/**
 * hangAnalysis composition —hang and deadlock triage
 *
 * Samples thread stacks repeatedly (jstack / goroutine / py-spy) and
 * classifies the hang as deadlock, blocked, spinning, waiting or unknown.
 * An off-CPU probe separates lock waiting from CPU spinning.
 */

import type { PerfConfig } from "../../types/config.js";
import type { PerfComposeDeps } from "./deps.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { Finding, HangAnalysisResult, PerfTarget, ThreadDump } from "../types/index.js";

/** Options for hangAnalysis */
export interface HangAnalysisComposeOptions {
  samples?: number;
  intervalMs?: number;
  cpuProbeMs?: number;
}

/**hang triage across JVM / Go / Python targets */
export async function hangAnalysis(
  target: PerfTarget,
  options: HangAnalysisComposeOptions = {},
  deps: PerfComposeDeps = {},
): Promise<HangAnalysisResult> {
  const config = deps.config ?? {};
  const runner = deps.runner;
  const samples = options.samples ?? 3;
  const intervalMs = options.intervalMs ?? 3000;
  const findings: Finding[] = [];

  const dumps = await collectDumps(target, samples, intervalMs, config, runner);
  const verdict = classifyDumps(dumps);

  const blockedThreads = verdict.blocked;
  const spinningThreads = verdict.spinning;

  if (verdict.kind === "deadlock") {
    findings.push({ severity: "critical", code: "THREAD_DEADLOCK", message: "Deadlock detected in thread dumps" });
  } else if (verdict.kind === "blocked") {
    findings.push({ severity: "warning", code: "THREAD_BLOCKED_HOT", message: `${blockedThreads.length} thread(s) stuck BLOCKED` });
  } else if (verdict.kind === "spinning") {
    findings.push({ severity: "warning", code: "CPU_SPINNING", message: `${spinningThreads.length} thread(s) spinning on CPU` });
  }

  if (target.runtime === "jvm" && (verdict.kind === "spinning" || verdict.kind === "unknown")) {
    try {
      const { JvmProfiler } = await import("../profilers/jvm.js");
      const wall = await new JvmProfiler({ config, ...(runner === undefined ? {} : { runner }) }).wall(target, {
        durationMs: options.cpuProbeMs ?? 2000,
      });
      if (wall.totalOffCpuMs > 0 && verdict.kind === "spinning") {
        verdict.kind = "blocked";
        verdict.confidence = Math.max(verdict.confidence, 0.7);
      }
    } catch {
      // Off-CPU confirmation is best effort
    }
  }

  return {
    runtime: target.runtime,
    dumps,
    verdict: { kind: verdict.kind, confidence: verdict.confidence },
    blockedThreads,
    spinningThreads,
    findings,
  };
}

async function collectDumps(
  target: PerfTarget,
  samples: number,
  intervalMs: number,
  config: Partial<PerfConfig>,
  runner: ExternalCommandRunner | undefined,
): Promise<ThreadDump[]> {
  if (target.runtime === "jvm") {
    const { ThreadDumper } = await import("../analysis/threads.js");
    return new ThreadDumper({ config, ...(runner === undefined ? {} : { runner }) }).series(target, { count: samples, intervalMs });
  }
  if (target.runtime === "go") {
    const { GoProfiler } = await import("../profilers/go.js");
    const go = new GoProfiler({ config, ...(runner === undefined ? {} : { runner }) });
    const dumps: ThreadDump[] = [];
    for (let index = 0; index < samples; index += 1) {
      const goroutines = await go.goroutine(target);
      dumps.push({
        timestamp: goroutines.timestamp,
        threads: goroutines.goroutines.map((entry) => ({
          name: `goroutine-${entry.id}`,
          id: String(entry.id),
          state:
            entry.state === "running"
              ? "RUNNABLE"
              : entry.state.includes("wait")
                ? "WAITING"
                : "UNKNOWN",
          native: false,
          frames: entry.stack.map((line) => ({ line })),
        })),
        deadlocks: [],
      });
      if (index + 1 < samples && intervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    return dumps;
  }
  if (target.runtime === "python") {
    const { PythonProfiler } = await import("../profilers/python.js");
    const python = new PythonProfiler({ config, ...(runner === undefined ? {} : { runner }) });
    const dumps: ThreadDump[] = [];
    for (let index = 0; index < samples; index += 1) {
      const stacks = await python.dump(target);
      dumps.push({
        timestamp: new Date(),
        threads: stacks.map((entry) => ({
          name: entry.name,
          id: String(entry.threadId),
          state: "UNKNOWN" as const,
          native: false,
          frames: entry.frames.map((frame) => ({ line: frame.frame })),
        })),
        deadlocks: [],
      });
      if (index + 1 < samples && intervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    return dumps;
  }
  if (target.runtime === "native") {
    const { NativeProfiler } = await import("../analysis/native/index.js");
    const native = new NativeProfiler({
      config,
      ...(runner === undefined ? {} : { runner }),
    });
    const dumps: ThreadDump[] = [];
    for (let index = 0; index < samples; index += 1) {
      try {
        dumps.push(await native.euStack(target));
      } catch {
        // eu-stack missing or blocked: pstack/gstack yields the same shape.
        dumps.push(await native.pstack(target));
      }
      if (index + 1 < samples && intervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    return dumps;
  }
  throw new (await import("../errors.js")).PerfError(
    (await import("../errors.js")).PerfErrorCode.InvalidTarget,
    `hangAnalysis does not support runtime ${target.runtime} dumps`,
    ["Use JVM, Go or Python targets for hang triage."],
  );
}

function classifyDumps(dumps: ThreadDump[]): {
  kind: HangAnalysisResult["verdict"]["kind"];
  confidence: number;
  blocked: HangAnalysisResult["blockedThreads"];
  spinning: HangAnalysisResult["spinningThreads"];
} {
  const empty = { blocked: [], spinning: [] } as {
    blocked: HangAnalysisResult["blockedThreads"];
    spinning: HangAnalysisResult["spinningThreads"];
  };
  if (dumps.length === 0) {
    return { kind: "unknown", confidence: 0, ...empty };
  }
  const latest = dumps[dumps.length - 1];
  if (latest === undefined) {
    return { kind: "unknown", confidence: 0, ...empty };
  }
  if (latest.deadlocks.length > 0) {
    return { kind: "deadlock", confidence: 0.95, ...empty };
  }
  const byId = new Map<string, Array<{ state: string; top: string }>>();
  for (const dump of dumps) {
    for (const thread of dump.threads) {
      const top = thread.frames[0]?.line ?? "";
      const list = byId.get(thread.id) ?? [];
      list.push({ state: thread.state, top });
      byId.set(thread.id, list);
    }
  }
  const blocked: HangAnalysisResult["blockedThreads"] = [];
  const spinning: HangAnalysisResult["spinningThreads"] = [];
  for (const [id, samples] of byId) {
    if (samples.length < 2) {
      continue;
    }
    const stable = samples.every((sample) => sample.top === samples[0]?.top);
    if (!stable) {
      continue;
    }
    const thread = latest.threads.find((entry) => entry.id === id);
    if (thread === undefined) {
      continue;
    }
    if (thread.state === "BLOCKED") {
      blocked.push(thread);
    } else if (thread.state === "RUNNABLE") {
      spinning.push(thread);
    }
  }
  if (blocked.length > 0) {
    return { kind: "blocked", confidence: 0.8, blocked, spinning };
  }
  if (spinning.length > 0) {
    return { kind: "spinning", confidence: 0.7, blocked, spinning };
  }
  const waiting = latest.threads.filter(
    (thread) => thread.state === "WAITING" || thread.state === "TIMED_WAITING",
  ).length;
  if (latest.threads.length > 0 && waiting / latest.threads.length > 0.5) {
    return { kind: "waiting", confidence: 0.6, ...empty };
  }
  return { kind: "unknown", confidence: 0.3, ...empty };
}
