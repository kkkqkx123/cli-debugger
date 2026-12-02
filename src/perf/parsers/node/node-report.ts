/**
 * Node diagnostic report parser
 *
 * Parses `--report-on-fatalerror` / `--report-on-signal` JSON reports
 * (header, javascriptHeap, resourceUsage, eventLoopUtilization) into a
 * NodeReportSummary plus raw event-loop lag extraction.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { NodeReportSummary } from "../../types/index.js";

interface NodeReport {
  header?: {
    event?: string;
    trigger?: string;
    nodeVersion?: string;
    commandLine?: string[];
  };
  javascriptHeap?: { totalMemory?: number; usedMemory?: number };
  javascriptStack?: unknown;
  resourceUsage?: { userCpuSeconds?: number; kernelCpuSeconds?: number };
  eventLoopUtilization?: { utilization?: number };
  libuv?: unknown[];
  environmentVariables?: Record<string, string>;
}

/** Parse a Node diagnostic report JSON document */
export function parseNodeReport(
  output: string,
  options: { file?: string } = {},
): NodeReportSummary {
  let document: NodeReport;
  try {
    document = JSON.parse(output) as NodeReport;
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse Node diagnostic report: invalid JSON",
      ["Generate the report with --report-on-signal first."],
      { cause: error },
    );
  }
  if (typeof document !== "object" || document === null || !("header" in document)) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse Node diagnostic report: missing header section",
      ["Generate the report with --report-on-signal first."],
    );
  }
  const heapUsed = document.javascriptHeap?.usedMemory ?? 0;
  const heapTotal = document.javascriptHeap?.totalMemory ?? 0;
  return {
    file: options.file ?? "",
    trigger: String(
      document.header?.event ?? document.header?.trigger ?? "unknown",
    ),
    nodeVersion: String(document.header?.nodeVersion ?? "unknown"),
    heapUsedBytes: heapUsed,
    heapTotalBytes: heapTotal,
  };
}

/** Extract event-loop lag samples from trace_events JSON */
export function parseTraceEvents(
  output: string,
): { events: number; top: Array<{ name: string; count: number }> } {
  let document: unknown;
  try {
    document = JSON.parse(output) as unknown;
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse trace events: invalid JSON",
      ["Capture trace_events with --trace-event-categories first."],
      { cause: error },
    );
  }
  const events = Array.isArray(document)
    ? document
    : (document as { traceEvents?: unknown[] }).traceEvents ?? [];
  if (!Array.isArray(events)) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse trace events: no traceEvents array",
      ["Capture trace_events with --trace-event-categories first."],
    );
  }
  const counts = new Map<string, number>();
  for (const event of events) {
    if (typeof event === "object" && event !== null) {
      const name = String(
        (event as Record<string, unknown>)["name"] ?? "unknown",
      );
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  const top = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);
  return { events: events.length, top };
}
