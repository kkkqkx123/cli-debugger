/**
 * SDK output collector
 *
 * Collects program output from protocol events and managed target process
 * streams into a bounded buffer that headless callers can drain.
 */

import type { DebugEvent } from "../types/debug.js";

/** Output stream a line came from */
export type OutputStream = "stdout" | "stderr";

/** Origin of an output line */
export type OutputSource = "protocol" | "target";

/** One captured output line */
export interface OutputLine {
  text: string;
  stream: OutputStream;
  timestamp: Date;
  source: OutputSource;
}

/** Options for querying collected output; limits take the most recent lines */
export interface OutputQueryOptions {
  /** Remove the returned lines from the buffer (default: false) */
  clear?: boolean;
  /** Only return lines from the given stream */
  stream?: OutputStream;
  /** Maximum number of most recent lines to return */
  limit?: number;
  /** Case-sensitive substring filter matched against line text */
  pattern?: string;
  /** Remove ANSI escape sequences from returned text */
  stripAnsi?: boolean;
  /** Truncate each returned line to this length */
  maxLength?: number;
  /** Remove secrets from returned text; enabled by default */
  redact?: boolean;
}

/** One-line digest of buffered output for polling and logs */
export interface OutputSummary {
  lines: number;
  stdout: number;
  stderr: number;
  last?: string;
}

/** Remove ANSI escape sequences from captured program output */
function stripOutputAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

/** Remove home directories and credential query fragments from shown text */
function redactContent(text: string): string {
  let out = text;
  const home = process.env["HOME"] ?? process.env["USERPROFILE"];
  if (home !== undefined && home !== "") {
    out = out.split(home).join("~");
  }
  out = out.replace(/([?&](?:password|passwd|secret|token|credential|api[_-]?key|auth[_-]?token)=)[^&\s]+/gi, "$1[redacted]");
  out = out.replace(/((?:password|passwd|secret|token|credential|api[_-]?key|private[_-]?key|bearer|authorization)["']?\s*[:=]\s*["']?)([^"',\s}]+)/gi, "$1[redacted]");
  return out;
}

/** Apply per-line presentation options to output text */
function formatOutputLine(text: string, options: OutputQueryOptions): string {
  let out = options.stripAnsi === true ? stripOutputAnsi(text) : text;
  if (options.redact !== false) out = redactContent(out);
  const maxLength = options.maxLength;
  if (maxLength !== undefined && Number.isFinite(maxLength) && maxLength >= 0 && out.length > Math.max(0, Math.floor(maxLength))) {
    const limit = Math.max(0, Math.floor(maxLength));
    out = out.slice(0, limit) + `... [truncated, ${out.length} chars total]`;
  }
  return out;
}

/** Default maximum number of buffered output lines */
const DEFAULT_CAPACITY = 2000;

/** Window used to suppress target/protocol duplicates of the same line */
const DEDUPE_WINDOW_MS = 1000;

/**
 * Bounded output buffer shared by protocol output events and managed
 * target process output.
 *
 * Some adapters (debugpy, js-debug) report program output both through the
 * protocol and through the target process stream. Lines observed from the
 * opposite source within the dedupe window are suppressed, while repeated
 * lines from the same source are preserved.
 *
 * Query limits take the most recent lines (tail consumption for logs),
 * unlike list views elsewhere which take the head.
 */
export class OutputCollector {
  private lines: OutputLine[] = [];
  private recent = new Map<string, { at: number; source: OutputSource }>();

  constructor(private readonly capacity: number = DEFAULT_CAPACITY) {}

  /** Append one output line */
  push(
    text: string,
    stream: OutputStream = "stdout",
    timestamp: Date = new Date(),
    source: OutputSource = "protocol",
  ): void {
    if (text.length === 0) return;

    const at = timestamp.getTime();
    const key = `${stream}\u0000${text}`;
    const previous = this.recent.get(key);
    if (
      previous !== undefined &&
      previous.source !== source &&
      Math.abs(at - previous.at) <= DEDUPE_WINDOW_MS
    ) {
      return;
    }

    this.lines.push({ text, stream, timestamp, source });
    this.recent.set(key, { at, source });
    if (this.lines.length > this.capacity) {
      this.lines.splice(0, this.lines.length - this.capacity);
    }
    if (this.recent.size > this.capacity) {
      const cutoff = at - DEDUPE_WINDOW_MS;
      for (const [entryKey, entry] of this.recent) {
        if (entry.at < cutoff) this.recent.delete(entryKey);
      }
    }
  }

  /** Append all text carried by a protocol output event */
  pushEvent(event: DebugEvent): void {
    const stream = event.stream ?? inferStream(event.data);
    const source: OutputSource = event.source ?? "protocol";
    for (const text of eventTexts(event.data)) {
      this.push(text, stream, event.timestamp, source);
    }
  }

  /** Query buffered lines, optionally removing the returned entries */
  query(options: OutputQueryOptions = {}): OutputLine[] {
    let selected = this.lines;
    if (options.stream !== undefined) {
      selected = selected.filter((line) => line.stream === options.stream);
    }
    if (options.pattern !== undefined && options.pattern !== "") {
      selected = selected.filter((line) => line.text.includes(options.pattern as string));
    }
    if (options.limit !== undefined && options.limit >= 0 && selected.length > options.limit) {
      selected = selected.slice(selected.length - options.limit);
    }

    const result = selected.map((line) => ({
      ...line,
      text: formatOutputLine(line.text, options),
    }));
    if (options.clear === true && result.length > 0) {
      const removed = new Set(selected);
      this.lines = this.lines.filter((line) => !removed.has(line));
    }
    return result;
  }

  /** One-line digest of the buffer without removing entries */
  summary(): OutputSummary {
    const stdout = this.lines.filter((line) => line.stream === "stdout").length;
    const stderr = this.lines.filter((line) => line.stream === "stderr").length;
    const last = this.lines[this.lines.length - 1];
    return {
      lines: this.lines.length,
      stdout,
      stderr,
      ...(last === undefined ? {} : { last: redactContent(last.text) }),
    };
  }

  /** Remove and return every buffered line */
  drain(): OutputLine[] {
    return this.query({ clear: true });
  }

  /** Return recent lines as plain text, without removing them */
  snapshot(limit = 200): string[] {
    return this.query({ limit }).map((line) => line.text);
  }

  /** Remove every buffered line */
  clear(): void {
    this.lines = [];
    this.recent.clear();
  }

  /** Number of buffered lines */
  get size(): number {
    return this.lines.length;
  }
}

function eventTexts(data: unknown): string[] {
  if (typeof data === "string") return [data];
  if (Array.isArray(data)) {
    return data
      .filter((item) => item !== null && item !== undefined)
      .map((item) => String(item));
  }
  if (data !== null && typeof data === "object") {
    const record = data as Record<string, unknown>;
    if (typeof record["text"] === "string") return [record["text"]];
    if (typeof record["output"] === "string") return [record["output"]];
  }
  return [];
}

function inferStream(data: unknown): OutputStream {
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    if (record["stream"] === "stderr" || record["category"] === "stderr") {
      return "stderr";
    }
  }
  return "stdout";
}