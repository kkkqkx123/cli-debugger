/**
 * Perf dispatch handlers — Go capabilities
 */

import type { DispatchContext } from "../context.js";
import { requireCommand, requireOption, readRequiredText } from "../helpers.js";

export async function handleGoBench({
  analyzer,
  options,
}: DispatchContext): Promise<unknown> {
  {
    const packages =
      options.command === undefined || options.command.length === 0
        ? ["./..."]
        : options.command;
    const profiles = (options.profiles ?? "cpu")
      .split(",")
      .map((entry) => entry.trim()) as Array<"cpu" | "mem" | "block" | "mutex">;
    return analyzer.goTrace.bench(packages, {
      ...(options.benchTime === undefined
        ? {}
        : { benchTime: options.benchTime }),
      profiles,
    });
  }
}

export async function handleGoBenchstat({
  analyzer,
  options,
}: DispatchContext): Promise<unknown> {
  {
    const packages =
      options.command === undefined || options.command.length === 0
        ? ["./..."]
        : options.command;
    return analyzer.goTrace.benchStat(packages, {
      ...(options.benchTime === undefined
        ? {}
        : { benchTime: options.benchTime }),
    });
  }
}

export async function handleGoGctrace({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    return analyzer.goTrace.gctrace(requireCommand(capabilityName, options), {
      ...(options.gogc === undefined ? {} : { gogc: options.gogc }),
    });
  }
}

export async function handleGoCpu({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.go.cpu(t, { durationMs: options.durationMs ?? 5000 });
}

export async function handleGoHeap({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.go.heap(t);
}

export async function handleGoGoroutine({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.go.goroutine(t);
}

export async function handleGoBlock({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.go.block(t);
}

export async function handleGoMutex({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.go.mutex(t);
}

export async function handleGoTrace({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.compose.traceAnalysis(t, {
    durationMs: options.durationMs ?? 5000,
    ...(options.file === undefined ? {} : { file: options.file }),
  });
}

export async function handleGoPprofDiff({
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const baselinePath = requireOption(
      capabilityName,
      "--baseline-file",
      options.baselineFile,
      "Pass a baseline pprof input (pprof -top text, folded stacks or CpuProfile JSON).",
    );
    const currentPath = requireOption(
      capabilityName,
      "--file",
      options.file,
      "Pass a current pprof input.",
    );
    const [{ parsePprofDiffInput }, { cpuDiff }] = await Promise.all([
      import("../../parsers/common/profile-input.js"),
      import("../../compose/cpu-diff.js"),
    ]);
    const [baselineText, currentText] = await Promise.all([
      readRequiredText(capabilityName, "--baseline-file", baselinePath),
      readRequiredText(capabilityName, "--file", currentPath),
    ]);
    return cpuDiff(
      parsePprofDiffInput(baselineText, baselinePath),
      parsePprofDiffInput(currentText, currentPath),
      { ...(options.top === undefined ? {} : { top: options.top }) },
    );
  }
}
