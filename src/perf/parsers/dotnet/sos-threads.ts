/**
 * SOS clrthreads + clrstack parser
 *
 * dotnet-dump analyze can emit a thread list with per-thread managed
 * stacks. The parser tolerates combined output and produces ThreadDump.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type {
  ThreadDump,
  ThreadEntry,
  ThreadState,
} from "../../types/index.js";

const THREAD_HEADER = /^\s*OS Thread\s+(?:Id|ID)\s*:\s*(?:0x)?([0-9a-fA-F]+)/i;
const LEGACY_HEADER = /^\s*(?:OS Thread|Thread)\s+(\d+)\b/i;
const CLRTHREADS_ROW =
  /^\s*(\d+)\s+(\d+)\s+([0-9a-fA-F]+)\s+([0-9a-fA-F]+)\s+([0-9a-fA-F]+)\s+(\S+)\s+(.*)$/;
const STACK_FRAME = /^\s*[0-9A-Fa-f]{8,}\s+[0-9A-Fa-f]{8,}\s+(.+)$/;
const STACK_TABLE = /^\s*(?:Child SP|IP Call Site)\b/i;

interface ThreadMeta {
  id: string;
  name: string;
  state: ThreadState;
}

function normalizeOsid(value: string): string {
  return value.toLowerCase().replace(/^0x/, "").replace(/^0+/, "") || "0";
}

function classify(text: string): ThreadState {
  const lower = text.toLowerCase();
  if (lower.includes("blocked")) {
    return "BLOCKED";
  }
  if (lower.includes("wait") || lower.includes("finalizer")) {
    return "WAITING";
  }
  if (lower.includes("running")) {
    return "RUNNABLE";
  }
  return "UNKNOWN";
}

function threadName(rest: string, osid: string): string {
  const parenthesized = /\(([^)]+)\)/.exec(rest);
  if (parenthesized?.[1] !== undefined && parenthesized[1].trim() !== "") {
    return parenthesized[1].trim();
  }
  const known = /(ThreadPool|Finalizer|Timer|Worker|IO Thread|GC Thread)/i.exec(
    rest,
  );
  if (known?.[1] !== undefined) {
    return known[1];
  }
  return `thread-${osid}`;
}

/** Parse SOS clrthreads / clrstack output into a ThreadDump */
export function parseSosThreads(output: string): ThreadDump {
  const threads: ThreadEntry[] = [];
  const byOsid = new Map<string, ThreadEntry>();
  const meta = new Map<string, ThreadMeta>();
  let current: ThreadEntry | undefined;

  const ensureThread = (osid: string, lineText: string): ThreadEntry => {
    const existing = byOsid.get(osid);
    if (existing !== undefined) {
      return existing;
    }
    const known = meta.get(osid);
    const entry: ThreadEntry = {
      name: known?.name ?? `thread-${osid}`,
      id: known?.id ?? String(Number.parseInt(osid, 16) || 0),
      state: known?.state ?? classify(lineText),
      native: false,
      frames: [],
    };
    threads.push(entry);
    byOsid.set(osid, entry);
    return entry;
  };

  for (const line of output.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const header = THREAD_HEADER.exec(line) ?? LEGACY_HEADER.exec(line);
    if (header !== null) {
      const osid = normalizeOsid(header[1] ?? "0");
      current = ensureThread(osid, line);
      continue;
    }
    const row = CLRTHREADS_ROW.exec(line);
    if (row !== null && !STACK_TABLE.test(line)) {
      const osid = normalizeOsid(row[3] ?? "0");
      const id = row[2] ?? "0";
      const rest = row[7] ?? "";
      meta.set(osid, {
        id,
        name: threadName(rest, osid),
        state: classify(rest),
      });
      continue;
    }
    if (current !== undefined && !STACK_TABLE.test(line)) {
      const frame = STACK_FRAME.exec(line);
      if (frame !== null || /^\s{2,}\S/.test(line)) {
        current.frames.push({ line: line.trim() });
      }
    }
  }

  if (threads.length === 0 && meta.size > 0) {
    for (const [osid, known] of meta) {
      threads.push({
        name: known.name,
        id: known.id,
        state: known.state,
        native: false,
        frames: [],
      });
      byOsid.set(osid, threads[threads.length - 1] as ThreadEntry);
    }
  }

  if (threads.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse SOS thread output",
      [
        'Run `dotnet-dump analyze <file> -c clrthreads -c "clrstack -all" -c exit`.',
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
