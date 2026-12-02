/**
 * SOS clrthreads + clrstack parser
 *
 * dotnet-dump analyze can emit a thread list with per-thread managed
 * stacks. The parser tolerates combined output and produces ThreadDump.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { ThreadDump, ThreadEntry, ThreadState } from "../../types/index.js";

const THREAD_ROW =
  /^\s*(\d+)\s+([0-9a-fA-F]+)\s+(\d+)\s+([0-9a-fA-F]+)\s+(\d+)\s+(\S+)\s*(.*)$/;
const STACK_HEADER = /^\s*(?:OS Thread|Thread)\s+(\d+)\b/i;

function classify(text: string): ThreadState {
  const lower = text.toLowerCase();
  if (lower.includes("blocked") || lower.includes("wait")) {
    return lower.includes("timed") ? "TIMED_WAITING" : "WAITING";
  }
  if (lower.includes("running")) {
    return "RUNNABLE";
  }
  return "UNKNOWN";
}

/** Parse SOS clrthreads / clrstack output into a ThreadDump */
export function parseSosThreads(output: string): ThreadDump {
  const threads: ThreadEntry[] = [];
  let current: ThreadEntry | undefined;

  for (const line of output.split("\n")) {
    const header = STACK_HEADER.exec(line);
    if (header !== null) {
      current = {
        name: `thread-${header[1] ?? "?"}`,
        id: header[1] ?? "0",
        state: classify(line),
        native: false,
        frames: [],
      };
      threads.push(current);
      continue;
    }
    const row = THREAD_ROW.exec(line);
    if (row !== null && /MTA|STA|ThreadPool|Finalizer/i.test(row[6] ?? "")) {
      current = {
        name: (row[7] ?? "").trim() || `thread-${row[1] ?? "?"}`,
        id: row[1] ?? "0",
        state: classify(row[6] ?? ""),
        native: false,
        frames: [],
      };
      threads.push(current);
      continue;
    }
    if (
      current !== undefined &&
      line.trim() !== "" &&
      /^\s{2,}\S/.test(line) &&
      !/^\s*(ID|OSID|ThreadCount|Total)\b/i.test(line)
    ) {
      current.frames.push({ line: line.trim() });
    }
  }

  if (threads.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse SOS thread output",
      [
        "Run `dotnet-dump analyze <file> -c clrthreads -c \"clrstack -all\" -c exit`.",
        "Check that the dump matches the installed SDK version.",
      ],
    );
  }

  return {
    timestamp: new Date(),
    threads,
    deadlocks: [],
  };
}
