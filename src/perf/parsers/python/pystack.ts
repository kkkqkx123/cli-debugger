/**
 * py-spy dump output parser
 *
 * Handles `py-spy dump --pid <pid>` text: one `Process <pid>: <cmd>`
 * header, then per-thread sections `Thread <id> (<name>): <state>`
 * followed by indented `function (file:line)` frames.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { PyStackTrace } from "../../types/index.js";

const THREAD_PATTERN =
  /^Thread\s+(0x[0-9a-fA-F]+|\d+)\s*(?:\((.+)\))?\s*:\s*(.*)$/;
const FRAME_PATTERN = /^\s*(.+?)\s+\((.+:\d+)\)\s*$/;

/** Parse py-spy dump text into per-thread stack traces */
export function parsePySpyDump(output: string): PyStackTrace[] {
  const traces: PyStackTrace[] = [];
  let current: PyStackTrace | null = null;

  const flush = (): void => {
    if (current !== null) {
      traces.push(current);
      current = null;
    }
  };

  for (const rawLine of output.split("\n")) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("Process ")) {
      continue;
    }
    const thread = THREAD_PATTERN.exec(trimmed);
    if (thread !== null) {
      flush();
      const rawId = thread[1] ?? "0";
      const threadId =
        rawId.startsWith("0x") || rawId.startsWith("0X")
          ? Number.parseInt(rawId, 16)
          : Number.parseInt(rawId, 10);
      current = {
        threadId: Number.isNaN(threadId) ? 0 : threadId,
        name: (thread[2] ?? thread[3] ?? "thread").trim() || "thread",
        frames: [],
      };
      continue;
    }
    if (current === null) {
      continue;
    }
    const frame = FRAME_PATTERN.exec(trimmed);
    if (frame !== null) {
      current.frames.push({
        frame: `${frame[2]} ${frame[1]}`.trim(),
      });
      continue;
    }
    if (trimmed !== "") {
      current.frames.push({ frame: trimmed });
    }
  }
  flush();

  if (traces.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse py-spy dump: no thread sections found",
      [
        "Check that py-spy can attach to the target (ptrace permissions).",
        "Run py-spy dump manually to inspect the output.",
      ],
    );
  }
  return traces;
}
