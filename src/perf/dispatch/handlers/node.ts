/**
 * Perf dispatch handlers — Node capabilities
 */

import type { DispatchContext } from "../context.js";
import { requireCommand, requireOption, readRequiredText } from "../helpers.js";

export async function handleNodeHeapDiff({
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    const baselinePath = requireOption(
      capabilityName,
      "--baseline-file",
      options.baselineFile,
      "Pass a baseline .heapsnapshot file.",
    );
    const currentPath = requireOption(
      capabilityName,
      "--file",
      options.file,
      "Pass a current .heapsnapshot file.",
    );
    const [{ parseHeapSnapshot }, { diffHistograms }] = await Promise.all([
      import("../../parsers/node/heap-snapshot.js"),
      import("../../compose/heap-diff.js"),
    ]);
    const [baselineText, currentText] = await Promise.all([
      readRequiredText(capabilityName, "--baseline-file", baselinePath),
      readRequiredText(capabilityName, "--file", currentPath),
    ]);
    return diffHistograms(
      parseHeapSnapshot(baselineText, { file: baselinePath }),
      parseHeapSnapshot(currentText, { file: currentPath }),
      {
        runtime: "js",
        ...(options.top === undefined ? {} : { top: options.top }),
      },
    );
  }
}

export async function handleNodeCpu({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.node.cdpCpuProfile(t, {
    durationMs: options.durationMs ?? 8000,
  });
}

export async function handleNodeHeap({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.node.cdpHeapSnapshot(t);
}

export async function handleNodeGc({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  return analyzer.node.parseGcLog(
    requireOption(
      capabilityName,
      "--log",
      options.log,
      "Pass a Node --trace-gc log file.",
    ),
  );
}

export async function handleNodeReport({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.nodeDiagnostics.report(t);
}

export async function handleNodeLoop({
  analyzer,
  t,
  options,
}: DispatchContext): Promise<unknown> {
  return analyzer.nodeDiagnostics.eventLoopDelay(t, {
    durationMs: options.durationMs ?? 5000,
  });
}

export async function handleNodeSnapshot({
  analyzer,
  t,
}: DispatchContext): Promise<unknown> {
  return analyzer.nodeDiagnostics.heapSnapshot(t);
}

export async function handleNodeProf({
  analyzer,
  options,
  capabilityName,
}: DispatchContext): Promise<unknown> {
  {
    if (options.file !== undefined && options.file.trim() !== "") {
      return analyzer.node.parseProfProcess(options.file);
    }
    return analyzer.node.profProcess(requireCommand(capabilityName, options));
  }
}
