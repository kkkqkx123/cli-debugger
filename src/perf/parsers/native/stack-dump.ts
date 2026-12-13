/**
 * eu-stack / pstack / gstack stack dump parser
 *
 * eu-stack prints blocks of `TID <n>:` followed by `#<depth> <address> in
 * <symbol> (...)` frames. pstack / gstack print `Thread <n> (...)` blocks
 * with `#<depth> <frame>` lines. Both shapes converge into a ThreadDump.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { ThreadDump, ThreadEntry } from "../../types/index.js";

const EU_TID = /^TID\s+(\d+):?$/;
const PSTACK_THREAD = /^Thread\s+(\d+)\s*\((.*)\):?\s*$/;
const FRAME = /^#\s*(\d+)\s+(.*)$/;

/** Parse eu-stack or pstack/gstack output into a ThreadDump */
export function parseNativeStackDump(
  content: string,
  options: { tool?: "eu-stack" | "pstack" } = {},
): ThreadDump {
  const source = options.tool ?? "stack dump";
  const trimmed = content.trim();
  if (trimmed === "") {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `${source} output is empty`,
      ["The target must still be running when the stack dump is taken."],
    );
  }
  const threads: ThreadEntry[] = [];
  let current: ThreadEntry | undefined;
  for (const line of trimmed.split(/\r?\n/)) {
    const text = line.trim();
    if (text === "") {
      continue;
    }
    const eu = EU_TID.exec(text);
    const ps = PSTACK_THREAD.exec(text);
    if (eu !== null) {
      if (current !== undefined) {
        threads.push(current);
      }
      current = {
        name: `tid-${eu[1]}`,
        id: eu[1] ?? "",
        state: "RUNNABLE",
        native: true,
        frames: [],
      };
      continue;
    }
    if (ps !== null) {
      if (current !== undefined) {
        threads.push(current);
      }
      current = {
        name: ps[2] !== undefined && ps[2] !== "" ? ps[2] : `thread-${ps[1]}`,
        id: ps[1] ?? "",
        state: "RUNNABLE",
        native: true,
        frames: [],
      };
      continue;
    }
    const frame = FRAME.exec(text);
    if (frame !== null && current !== undefined) {
      current.frames.push({ line: frame[2]?.trim() ?? text });
    }
  }
  if (current !== undefined) {
    threads.push(current);
  }
  if (threads.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No thread blocks found in ${source} output`,
      [
        "The output may be truncated or the tool errored; check stderr.",
        "gdb (native.gdbstack) is an alternative when ptrace is allowed.",
      ],
    );
  }
  return {
    timestamp: new Date(),
    threads,
    deadlocks: [],
  };
}
