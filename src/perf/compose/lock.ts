/**
 * lockAnalysis composition — cross-language lock and race analysis
 *
 * Selects the lock source by runtime and tool override: jstack for JVM
 * dumps, async-profiler lock for JVM sampling, perf-lock for native,
 * helgrind/drd for wrapped native commands.
 */

import type { PerfComposeDeps } from "./deps.js";
import type { Finding, LockAnalysisResult, PerfTarget } from "../types/index.js";

/** Options for lockAnalysis */
export interface LockAnalysisComposeOptions {
  durationMs?: number;
  samples?: number;
  tool?: "auto" | "jstack" | "async-profiler" | "perf-lock" | "helgrind" | "drd";
  command?: string[];
}

/** Cross-language lock contention and deadlock analysis */
export async function lockAnalysis(
  target: PerfTarget,
  options: LockAnalysisComposeOptions = {},
  deps: PerfComposeDeps = {},
): Promise<LockAnalysisResult> {
  const config = deps.config ?? {};
  const runner = deps.runner;
  const durationMs = options.durationMs ?? 5000;
  const tool = options.tool ?? "auto";
  const findings: Finding[] = [];

  if ((tool === "auto" && target.runtime === "jvm") || tool === "jstack") {
    const { ThreadDumper } = await import("../analysis/threads.js");
    const dumps = await new ThreadDumper({ config, ...(runner === undefined ? {} : { runner }) }).series(target, {
      count: options.samples ?? 3,
      intervalMs: 1000,
    });
    const latest = dumps[dumps.length - 1];
    if (latest === undefined) {
      throw new (await import("../errors.js")).PerfError(
        (await import("../errors.js")).PerfErrorCode.OutputParseError,
        "Thread series produced no dumps",
        ["Verify jstack can attach to the target."],
      );
    }
    const blocked = latest.threads.filter((thread) => thread.state === "BLOCKED").length;
    const contentions = blocked > 0
      ? [{ lock: "jstack-blocked", waiters: blocked, totalWaitMs: 0 }]
      : [];
    if (latest.deadlocks.length > 0) {
      findings.push({ severity: "critical", code: "THREAD_DEADLOCK", message: `Detected ${latest.deadlocks.length} deadlock(s)` });
    } else if (latest.threads.length > 0 && blocked / latest.threads.length > 0.2) {
      findings.push({ severity: "warning", code: "THREAD_BLOCKED_HOT", message: `Blocked threads: ${blocked}/${latest.threads.length}` });
    }
    return {
      runtime: target.runtime,
      profile: { tool: "jstack", durationMs, contentions, deadlocks: latest.deadlocks },
      findings,
    };
  }

  if (tool === "async-profiler") {
    const { JvmProfiler } = await import("../profilers/jvm.js");
    const profile = await new JvmProfiler({ config, ...(runner === undefined ? {} : { runner }) }).lock(target, { durationMs });
    if (profile.contentions.length > 10) {
      findings.push({ severity: "warning", code: "LOCK_CONTENTION", message: `Lock contentions: ${profile.contentions.length}` });
    }
    return { runtime: target.runtime, profile, findings };
  }

  if (tool === "helgrind" || tool === "drd") {
    if (options.command === undefined) {
      throw new (await import("../errors.js")).PerfError(
        (await import("../errors.js")).PerfErrorCode.InvalidInput,
        `${tool} requires a wrapped launch command`,
        ["Pass command explicitly for helgrind/drd analysis."],
      );
    }
    const { NativeProfiler } = await import("../analysis/native/index.js");
    const profiler = new NativeProfiler({ config, ...(runner === undefined ? {} : { runner }) });
    const profile = tool === "helgrind"
      ? await profiler.helgrind(options.command)
      : await profiler.drd(options.command);
    if ((profile.races?.length ?? 0) > 0) {
      findings.push({ severity: "critical", code: "LOCK_RACE", message: `Detected ${profile.races?.length} data race(s)` });
    }
    if (profile.deadlocks.length > 0) {
      findings.push({ severity: "critical", code: "THREAD_DEADLOCK", message: `Detected ${profile.deadlocks.length} deadlock(s)` });
    }
    return { runtime: target.runtime, profile, findings };
  }

  const { NativeProfiler } = await import("../analysis/native/index.js");
  try {
    const profile = await new NativeProfiler({ config, ...(runner === undefined ? {} : { runner }) }).offCpu(target, { durationMs });
    return {
      runtime: target.runtime,
      profile: {
        tool: "perf-lock",
        durationMs,
        contentions: profile.hotSpots.slice(0, 20).map((entry) => ({
          lock: entry.symbol,
          waiters: 1,
          totalWaitMs: entry.offCpuMs,
        })),
        deadlocks: [],
      },
      findings,
    };
  } catch (error) {
    throw new (await import("../errors.js")).PerfError(
      (await import("../errors.js")).PerfErrorCode.InvalidTarget,
      error instanceof Error ? error.message : "Lock analysis is unavailable for this target",
      ["Use jstack for JVM, helgrind for wrapped native commands."],
    );
  }
}
