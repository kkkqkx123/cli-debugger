/**
 * jstack -l / jcmd Thread.print output parser
 *
 * Handles modern JDK thread dumps including the SMR header, lock lines,
 * ownable synchronizers and the trailing deadlock section.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type {
  ThreadDump,
  ThreadEntry,
  ThreadFrame,
  ThreadState,
} from "../../types/index.js";

const THREAD_HEADER_PATTERN =
  /^"(.+)"\s+#(\d+)(?:\s+\[([^\]]+)\])?.*?(?:nid=(\S+))?/;
const STATE_PATTERN = /java\.lang\.Thread\.State:\s*([A-Z_]+)/;

function toState(raw: string | undefined): ThreadState {
  if (raw === "RUNNABLE") {
    return "RUNNABLE";
  }
  if (raw === "WAITING") {
    return "WAITING";
  }
  if (raw === "TIMED_WAITING") {
    return "TIMED_WAITING";
  }
  if (raw === "BLOCKED") {
    return "BLOCKED";
  }
  return "UNKNOWN";
}

/** Parse a full thread dump into structured threads and deadlocks */
export function parseThreadDump(output: string): ThreadDump {
  const threads: ThreadEntry[] = [];
  const deadlocks: string[][] = [];
  let current: ThreadEntry | null = null;
  let inDeadlockSection = false;
  let currentDeadlock: string[] | null = null;

  const flushThread = (): void => {
    if (current !== null) {
      threads.push(current);
      current = null;
    }
  };
  const flushDeadlock = (): void => {
    if (currentDeadlock !== null && currentDeadlock.length > 0) {
      deadlocks.push(currentDeadlock);
    }
    currentDeadlock = null;
  };

  for (const rawLine of output.split("\n")) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (
      trimmed.startsWith("Found one Java-level deadlock") ||
      (trimmed.startsWith("Found ") && trimmed.includes("deadlock"))
    ) {
      inDeadlockSection = true;
      flushThread();
      continue;
    }
    if (inDeadlockSection) {
      if (trimmed === "") {
        flushDeadlock();
        continue;
      }
      if (/^=+$/.test(trimmed)) {
        continue;
      }
      const quoted = /^"(.+)"(?::|$)/.exec(trimmed);
      if (quoted?.[1] !== undefined) {
        if (currentDeadlock === null) {
          currentDeadlock = [];
        }
        currentDeadlock.push(quoted[1]);
        continue;
      }
      if (trimmed.startsWith("JNI global refs")) {
        flushDeadlock();
        inDeadlockSection = false;
        continue;
      }
      continue;
    }

    if (trimmed.startsWith('"')) {
      flushThread();
      const header = THREAD_HEADER_PATTERN.exec(trimmed);
      if (header !== null) {
        const id = header[2] ?? header[3] ?? header[4] ?? "0";
        current = {
          name: header[1] ?? "unknown",
          id,
          state: "UNKNOWN",
          native: false,
          frames: [],
        };
      } else {
        current = {
          name: trimmed,
          id: "0",
          state: "UNKNOWN",
          native: false,
          frames: [],
        };
      }
      continue;
    }

    if (current === null) {
      continue;
    }

    const stateMatch = STATE_PATTERN.exec(trimmed);
    if (stateMatch !== null) {
      current.state = toState(stateMatch[1]);
      continue;
    }
    if (trimmed === "native" || trimmed.startsWith("native ")) {
      current.native = true;
      continue;
    }
    if (
      trimmed.startsWith("at ") ||
      trimmed.startsWith("- waiting") ||
      trimmed.startsWith("- locked") ||
      trimmed.startsWith("- parking") ||
      trimmed.startsWith("Locked ownable synchronizers") ||
      trimmed.startsWith("- None") ||
      trimmed.startsWith("- <")
    ) {
      const frame: ThreadFrame = { line: trimmed };
      current.frames.push(frame);
    }
  }

  flushThread();
  flushDeadlock();

  if (threads.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse thread dump: no threads found",
      [
        "Check that the target is a running JVM and jstack completed successfully.",
      ],
    );
  }

  return { timestamp: new Date(), threads, deadlocks };
}

/** Count threads by state for report aggregation */
export function countThreadStates(dump: ThreadDump): Array<{
  state: ThreadState;
  count: number;
}> {
  const counts = new Map<ThreadState, number>();
  for (const thread of dump.threads) {
    counts.set(thread.state, (counts.get(thread.state) ?? 0) + 1);
  }
  return [...counts.entries()].map(([state, count]) => ({ state, count }));
}
