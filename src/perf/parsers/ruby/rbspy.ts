/**
 * rbspy dump parser
 *
 * rbspy prints one block per thread with an id and state header followed
 * by indented Ruby frames.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { ThreadDump, ThreadEntry, ThreadState } from "../../types/index.js";

const THREAD_HEADER = /^Thread\s+(\d+)(?:\s+\(id:\s*(\d+)\))?(?:\s+\(([^)]*)\))?/i;

function stateOf(text: string): ThreadState {
  const lower = text.toLowerCase();
  if (lower.includes("blocked") || lower.includes("sleep") || lower.includes("wait")) {
    return "WAITING";
  }
  if (lower.includes("running") || lower.includes("run")) {
    return "RUNNABLE";
  }
  return "UNKNOWN";
}

/** Parse `rbspy dump` output into a ThreadDump */
export function parseRbSpyDump(output: string): ThreadDump {
  const threads: ThreadEntry[] = [];
  let current: ThreadEntry | undefined;

  for (const line of output.split("\n")) {
    const header = THREAD_HEADER.exec(line.trim());
    if (header !== null) {
      const index = header[1] ?? "0";
      current = {
        name: `Thread ${index}`,
        id: header[2] ?? index,
        state: stateOf(header[3] ?? line),
        native: false,
        frames: [],
      };
      threads.push(current);
      continue;
    }
    if (current !== undefined) {
      const trimmed = line.trim();
      if (
        trimmed === "" ||
        /^Process\s+\d+/i.test(trimmed) ||
        /^Version:/i.test(trimmed)
      ) {
        continue;
      }
      if (/^\s{2,}/.test(line) || /\(\S+:\d+\)/.test(trimmed)) {
        current.frames.push({ line: trimmed });
      }
    }
  }

  if (threads.length === 0) {
    // rbspy >= 0.30 renamed "dump" to "snapshot" and prints a single
    // thread stack without a "Thread N" header.
    const frames = output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && line.includes(" - "))
      .map((line) => ({ line }));
    if (frames.length > 0) {
      return {
        timestamp: new Date(),
        threads: [
          {
            name: "main",
            id: "0",
            state: "UNKNOWN",
            native: false,
            frames,
          },
        ],
        deadlocks: [],
      };
    }
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse rbspy dump output",
      ["Run `rbspy dump --pid <pid>` manually to inspect the output."],
    );
  }

  return { timestamp: new Date(), threads, deadlocks: [] };
}
