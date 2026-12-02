/**
 * Node diagnostic report helpers
 *
 * Covers --report-on-signal triggering, trace_events capture flags and
 * heap-snapshot signal handling. Processes whose flags were not enabled
 * at launch produce guided errors instead of silent empty results.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { PerfError, PerfErrorCode } from "../errors.js";
import { parseNodeReport, parseTraceEvents } from "../parsers/node/node-report.js";
import { ensureJsTarget } from "./node.js";
import { CdpTransport } from "../../protocol/js-debug/cdp-transport.js";
import type { NodeReportSummary, PerfTarget } from "../types.js";

/** Options for Node diagnostic operations */
export interface RunNodeReportOptions {
  timeout?: number;
  outputDir?: string;
  signal?: string;
  categories?: string[];
}

/** Trigger a diagnostic report via SIGUSR2 and read the newest file */
export async function triggerNodeReport(
  target: PerfTarget,
  options: RunNodeReportOptions = {},
): Promise<NodeReportSummary> {
  ensureJsTarget(target);
  const signal = options.signal ?? "SIGUSR2";
  try {
    process.kill(target.pid, signal as NodeJS.Signals);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.AttachFailed,
      `Failed to signal PID ${target.pid} with ${signal}`,
      [
        "Launch node with --report-on-signal --report-signal=SIGUSR2.",
        "Verify the current user can signal the target process.",
      ],
      { cause: error },
    );
  }
  const outputDir = options.outputDir ?? process.cwd();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  let entries: string[];
  try {
    entries = await fs.readdir(outputDir);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Report directory is not readable: ${outputDir}`,
      ["Check that outputDir exists and is writable."],
      { cause: error },
    );
  }
  const reports = entries
    .filter((entry) => entry.startsWith("report.") && entry.endsWith(".json"))
    .sort()
    .reverse();
  const latest = reports[0];
  if (latest === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "No Node diagnostic report appeared after signalling",
      [
        "Launch node with --report-on-signal --report-filename set.",
        "Check the process stderr for report write errors.",
      ],
    );
  }
  const file = path.join(outputDir, latest);
  const content = await fs.readFile(file, "utf8").catch((error: unknown) => {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `Diagnostic report is not readable: ${file}`,
      ["Check file permissions on the report directory."],
      { cause: error },
    );
  });
  return parseNodeReport(content, { file });
}

/** Parse an existing diagnostic report file */
export async function readNodeReportFile(file: string): Promise<NodeReportSummary> {
  let content: string;
  try {
    content = await fs.readFile(file, "utf8");
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Diagnostic report is not readable: ${file}`,
      ["Check that the path exists and is readable."],
      { cause: error },
    );
  }
  return parseNodeReport(content, { file });
}

/** Measure event-loop delay via CDP Runtime.evaluate + perf_hooks */
export async function measureEventLoopDelay(
  target: PerfTarget,
  options: { durationMs?: number; timeout?: number } = {},
): Promise<{ p50Ms: number; p99Ms: number; maxMs: number }> {
  ensureJsTarget(target);
  const endpoint = target.cdpEndpoint ?? "ws://127.0.0.1:9229";
  const normalized = endpoint.replace(/^ws:\/\//, "http://");
  let url: URL;
  try {
    url = new URL(normalized);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid CDP endpoint: '${endpoint}'`,
      ["Use a ws://host:port endpoint from the inspector."],
      { cause: error },
    );
  }
  const host = url.hostname === "" ? "127.0.0.1" : url.hostname;
  const port = url.port === "" ? 9229 : Number.parseInt(url.port, 10);
  const durationMs = options.durationMs ?? 5000;
  const transport = new CdpTransport(host, port, options.timeout ?? 30000);
  await transport.connect().catch((error: unknown) => {
    throw new PerfError(
      PerfErrorCode.AttachFailed,
      `Failed to connect to CDP endpoint ${endpoint}: ${(error as Error).message}`,
      ["Launch node with --inspect to expose the CDP endpoint."],
      { cause: error },
    );
  });
  try {
    const expression = `(() => { const { monitorEventLoopDelay } = require('perf_hooks'); const h = monitorEventLoopDelay({ resolution: 10 }); h.enable(); return new Promise((resolve) => setTimeout(() => { h.disable(); const p50 = h.percentile(50) / 1e6; const p99 = h.percentile(99) / 1e6; const max = h.max / 1e6; resolve({ p50, p99, max }); }, ${Math.max(100, durationMs)})); })()`;
    const result = await transport.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const value = (result["result"] as { value?: unknown } | undefined)?.value as
      | { p50?: number; p99?: number; max?: number }
      | undefined;
    if (value === undefined) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "CDP event-loop probe returned no value",
        ["Retry on an idle process with --inspect enabled."],
      );
    }
    return {
      p50Ms: value.p50 ?? 0,
      p99Ms: value.p99 ?? 0,
      maxMs: value.max ?? 0,
    };
  } finally {
    await transport.close().catch(() => undefined);
  }
}

/** Parse a trace_events JSON file */
export async function readTraceEventsFile(
  file: string,
): Promise<{ file: string; events: number; top: Array<{ name: string; count: number }> }> {
  let content: string;
  try {
    content = await fs.readFile(file, "utf8");
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Trace events file is not readable: ${file}`,
      ["Capture with --trace-event-categories first."],
      { cause: error },
    );
  }
  const parsed = parseTraceEvents(content);
  return { file, ...parsed };
}
