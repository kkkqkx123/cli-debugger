/**
 * Perf dispatch handlers — Dotnet capabilities
 */

import type { DispatchContext } from "../context.js";
import { requireOption, readRequiredText } from "../helpers.js";

export async function handleDotnetBench({
  analyzer,
  options,
}: DispatchContext): Promise<unknown> {
  {
    return analyzer.dotnet.bench({
      ...(options.file === undefined ? {} : { file: options.file }),
      ...(options.command === undefined ? {} : { command: options.command }),
    });
  }
}

export async function handleDotnetGcdumpDiff({
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const baselinePath = requireOption(
      capabilityName,
      "--baseline-file",
      options.baselineFile,
      "Pass a baseline .gcdump file.",
    );
    const currentPath = requireOption(
      capabilityName,
      "--file",
      options.file,
      "Pass a current .gcdump file.",
    );
    const [{ parseGcdumpFile }, { diffHistograms }] = await Promise.all([
      import("../../parsers/dotnet/gcdump.js"),
      import("../../compose/heap-diff.js"),
    ]);
    const [baselineText, currentText] = await Promise.all([
      readRequiredText(capabilityName, "--baseline-file", baselinePath),
      readRequiredText(capabilityName, "--file", currentPath),
    ]);
    return diffHistograms(
      parseGcdumpFile(baselineText, { file: baselinePath }),
      parseGcdumpFile(currentText, { file: currentPath }),
      {
        runtime: "dotnet",
        ...(options.top === undefined ? {} : { top: options.top }),
      },
    );
  }
}

export async function handleDotnetSos({
  analyzer,
  t,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    return analyzer.dotnet.sos(t, {
      file: requireOption(
        capabilityName,
        "--file",
        options.file,
        "Pass a process dump file collected with dotnet.dump.",
      ),
      ...(options.cmd === undefined ? {} : { cmd: options.cmd }),
    });
  }
}

export async function handleDotnetTraceProviders({
  analyzer,
}: DispatchContext): Promise<unknown> {
  return analyzer.dotnet.listTraceProviders();
}

export async function handleDotnetCpu({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.dotnet.cpu(t, { durationMs: options.durationMs ?? 5000 });
}

export async function handleDotnetHeap({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.dotnet.heap(t);
}

export async function handleDotnetGc({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.dotnet.gc(t, { durationMs: options.durationMs ?? 5000 });
}

export async function handleDotnetThreads({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.dotnet.threads(t);
}

export async function handleDotnetCounters({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.dotnet.counters(t, {
    durationMs: options.durationMs ?? 5000,
  });
}

export async function handleDotnetDump({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.dotnet.dump(
    t,
    options.outputFile === undefined ? {} : { outputFile: options.outputFile },
  );
}
