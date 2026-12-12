/**
 * Format Module
 *
 * String-based formatting utilities for debug data.
 * Unlike the CLI formatter (which writes to stdout), this module
 * returns formatted strings that can be used programmatically.
 *
 * @example
 * ```ts
 * import { createFormat } from 'cli-debugger/sdk/format';
 *
 * const format = createFormat();
 * console.log(format.variables(locals));
 * console.log(format.table(['Name', 'Value'], [['count', '42']]));
 * ```
 */

import type {
  ThreadInfo,
  StackFrame,
  BreakpointInfo,
  Variable,
  DebugEvent,
} from "../../types/debug.js";
import type { AutoContext } from "../../session/manager.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/** Options for formatting */
export interface FormatOptions {
  /** Whether to enable ANSI colors (default: false) */
  color?: boolean;
  /** Whether to truncate long values (default: true) */
  truncate?: boolean;
  /** Maximum length of a single value string (default: 500) */
  maxValueLength?: number;
  /** Maximum number of items in an array preview (default: 10) */
  maxArrayPreview?: number;
  /** Indentation level (default: 0) */
  indent?: number;
  /** Maximum rows rendered by list and table methods
   * @deprecated Use `maxRows` (preferred; applies to list and table). Removed in the next major version.
   */
  limit?: number;
  /** Maximum rows rendered by list and table methods */
  maxRows?: number;
  /** Case-sensitive substring filter matched against rendered content */
  pattern?: string;
  /** Remove secrets from rendered values; enabled by default */
  redact?: boolean;
  /** Thread id to mark as active; no marker is shown when absent */
  activeId?: string;
}

/** Sections selectable for compact context rendering */
export type ContextSection =
  | "thread"
  | "location"
  | "source"
  | "locals"
  | "stack"
  | "output"
  | "threads"
  | "breakpoints";

/** Options for compact auto-context rendering */
export interface ContextFormatOptions extends FormatOptions {
  /** Sections to include (default: all present sections) */
  fields?: ContextSection[];
  /** Maximum stack frames rendered */
  stackLimit?: number;
  /** Maximum variables rendered */
  localsLimit?: number;
  /** Maximum threads rendered */
  threadsLimit?: number;
  /** Maximum source context lines rendered; inherits outputLimit when absent */
  sourceLimit?: number;
  /** Maximum program output lines rendered */
  outputLimit?: number;
}

// ─── Internal Helpers ────────────────────────────────────────────────────────

const MAX_VALUE_LENGTH = 500;

const MAX_ARRAY_PREVIEW = 10;

function truncateValue(val: string, maxLen = MAX_VALUE_LENGTH): string {
  if (val.length <= maxLen) return val;
  return val.slice(0, maxLen) + `... [truncated, ${val.length} chars total]`;
}

function formatVariableValue(v: Variable, options: FormatOptions): string {
  if (v.isNull) return options.color ? "\x1b[31mnull\x1b[0m" : "null";
  if (options.redact !== false && isSensitiveKey(v.name)) return "[redacted]";
  const maxValue = options.maxValueLength ?? MAX_VALUE_LENGTH;
  const maxArray = options.maxArrayPreview ?? MAX_ARRAY_PREVIEW;
  if (Array.isArray(v.value)) {
    const items = options.redact === false ? v.value : (redactDeepValue(v.value) as unknown[]);
    const preview = items.length > maxArray
      ? [...items.slice(0, maxArray), `... [${items.length - maxArray} more items]`]
      : items;
    let text: string;
    try {
      text = JSON.stringify(preview);
    } catch {
      text = String(preview);
    }
    if (options.truncate !== false) text = truncateValue(text, maxValue);
    return text;
  }
  if (typeof v.value === "object" && v.value !== null) {
    const cleaned = options.redact === false ? v.value : redactDeepValue(v.value);
    let text: string;
    try {
      text = JSON.stringify(cleaned);
    } catch {
      text = String(cleaned as unknown);
    }
    if (options.truncate !== false) text = truncateValue(text, maxValue);
    return text;
  }
  let val = String(v.value);
  if (options.redact !== false) val = redactContent(val);
  if (options.truncate !== false) {
    val = truncateValue(val, maxValue);
  }
  return val;
}

/** Normalize an optional limit into a safe non-negative integer */
function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/** Whether rendered text matches the optional substring pattern */
function matchesPattern(text: string, pattern: string | undefined): boolean {
  if (pattern === undefined || pattern === "") return true;
  return text.includes(pattern);
}

/** Whether a variable name looks like it holds a secret */
function isSensitiveKey(name: string): boolean {
  return /password|passwd|secret|token|credential|api[_-]?key|private[_-]?key|bearer|authorization/i.test(name);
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

/** Recursively redact nested objects while keeping their shape usable */
function redactDeepValue(value: unknown): unknown {
  if (typeof value === "string") return redactContent(value);
  if (Array.isArray(value)) return value.map(redactDeepValue);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) {
        out[key] = "[redacted]";
      } else {
        out[key] = redactDeepValue(entry);
      }
    }
    return out;
  }
  return value;
}

function indent(text: string, level: number): string {
  if (level === 0) return text;
  const prefix = "  ".repeat(level);
  return text
    .split("\n")
    .map((line) => (line ? prefix + line : line))
    .join("\n");
}

// ─── Format Module ───────────────────────────────────────────────────────────

export type FormatModule = ReturnType<typeof createFormat>;

/**
 * Create a format utility object.
 *
 * All methods return strings (unlike the CLI formatter which writes to stdout).
 */
export function createFormat() {
  const defaultOptions: FormatOptions = {};

  return {
    /**
     * Format a single variable as a string.
     * @example `"int count = 42"`
     */
    variable(v: Variable, options?: FormatOptions): string {
      const opts = { ...defaultOptions, ...options };
      const val = formatVariableValue(v, opts);
      const typeStr = opts.color ? `\x1b[90m${v.type}\x1b[0m` : v.type;
      return `${typeStr} ${v.name} = ${val}`;
    },

    /**
     * Format a list of variables as a formatted block.
     * @example
     * ```
     * int count = 42
     * string name = "hello"
     * ```
     */
    variables(vars: Variable[], options?: FormatOptions): string {
      const opts = { ...defaultOptions, ...options };
      const pattern = opts.pattern;
      const filtered = pattern === undefined || pattern === ""
        ? vars
        : vars.filter((v) =>
          matchesPattern(v.name, pattern) ||
          matchesPattern(v.type, pattern) ||
          matchesPattern(String(v.value), pattern),
        );
      const limit = normalizeLimit(opts.maxRows ?? opts.limit, filtered.length);
      const display = filtered.slice(0, Math.min(filtered.length, limit));
      if (display.length === 0) {
        if (pattern !== undefined && pattern !== "") {
          return opts.color ? "\x1b[90m(no matches)\x1b[0m" : "(no matches)";
        }
        return opts.color ? "\x1b[90m(no variables)\x1b[0m" : "(no variables)";
      }

      const lines = display.map((v) => this.variable(v, opts));
      return indent(lines.join("\n"), opts.indent ?? 0);
    },

    /**
     * Format stack frames.
     * @example
     * ```
     * -> #0 App.main at App.java:42
     *    #1 App.run at App.java:10
     * ```
     */
    stack(frames: StackFrame[], options?: FormatOptions): string {
      const opts = { ...defaultOptions, ...options };
      const pattern = opts.pattern;
      const filtered = pattern === undefined || pattern === ""
        ? frames
        : frames.filter((f) =>
          matchesPattern(f.method, pattern) ||
          matchesPattern(`${f.location}:${f.line}`, pattern),
        );
      const limit = normalizeLimit(opts.maxRows ?? opts.limit, filtered.length);
      const display = filtered.slice(0, Math.min(filtered.length, limit));
      if (display.length === 0) {
        if (pattern !== undefined && pattern !== "") {
          return opts.color ? "\x1b[90m(no matches)\x1b[0m" : "(no matches)";
        }
        return opts.color ? "\x1b[90m(empty stack)\x1b[0m" : "(empty stack)";
      }

      const lines = display.map((f, i) => {
        const marker = i === 0
          ? (opts.color ? " \x1b[33m->\x1b[0m" : " ->")
          : "   ";
        const native = f.isNative ? " [native]" : "";
        const method = opts.redact === false ? f.method : redactContent(f.method);
        const location = opts.redact === false ? f.location : redactContent(f.location);
        return `${marker} #${i} ${method} at ${location}:${f.line}${native}`;
      });
      return indent(lines.join("\n"), opts.indent ?? 0);
    },

    /**
     * Format a thread list.
     * @example
     * ```
     * * 1: main [SUSPENDED]
     *   2: worker [RUNNING]
     * ```
     */
    threads(threads: ThreadInfo[], options?: FormatOptions): string {
      const opts = { ...defaultOptions, ...options };
      const pattern = opts.pattern;
      const filtered = pattern === undefined || pattern === ""
        ? threads
        : threads.filter((t) => matchesPattern(t.id, pattern) || matchesPattern(t.name, pattern) || matchesPattern(t.state, pattern));
      const limit = normalizeLimit(opts.maxRows ?? opts.limit, filtered.length);
      const display = filtered.slice(0, Math.min(filtered.length, limit));
      if (display.length === 0) {
        if (pattern !== undefined && pattern !== "") {
          return opts.color ? "\x1b[90m(no matches)\x1b[0m" : "(no matches)";
        }
        return opts.color ? "\x1b[90m(no threads)\x1b[0m" : "(no threads)";
      }

      const activeId = opts.activeId;
      const lines = display.map((t) => {
        const isActive = activeId !== undefined && t.id === activeId;
        const marker = isActive
          ? (opts.color ? " \x1b[33m*\x1b[0m" : " *")
          : "  ";
        const status = t.isSuspended
          ? (opts.color ? "\x1b[31mSUSPENDED\x1b[0m" : "SUSPENDED")
          : "RUNNING";
        const name = opts.redact === false ? t.name : redactContent(t.name);
        return `${marker} ${t.id}: ${name} [${status}]`;
      });
      return indent(lines.join("\n"), opts.indent ?? 0);
    },

    /**
     * Format a breakpoint list.
     * @example
     * ```
     * bp-1: App.java:42 enabled (hits: 3)
     * bp-2: App.java:50 disabled (hits: 0)
     * ```
     */
    breakpoints(bps: BreakpointInfo[], options?: FormatOptions): string {
      const opts = { ...defaultOptions, ...options };
      const pattern = opts.pattern;
      const filtered = pattern === undefined || pattern === ""
        ? bps
        : bps.filter((bp) =>
          matchesPattern(bp.id, pattern) ||
          matchesPattern(bp.location, pattern) ||
          matchesPattern(bp.condition ?? "", pattern),
        );
      const limit = normalizeLimit(opts.maxRows ?? opts.limit, filtered.length);
      const display = filtered.slice(0, Math.min(filtered.length, limit));
      if (display.length === 0) {
        if (pattern !== undefined && pattern !== "") {
          return opts.color ? "\x1b[90m(no matches)\x1b[0m" : "(no matches)";
        }
        return opts.color ? "\x1b[90m(no breakpoints)\x1b[0m" : "(no breakpoints)";
      }

      const lines = display.map((bp) => {
        const status = bp.enabled
          ? (opts.color ? "\x1b[32menabled\x1b[0m" : "enabled")
          : (opts.color ? "\x1b[31mdisabled\x1b[0m" : "disabled");
        const location = opts.redact === false ? bp.location : redactContent(bp.location);
        const rawCond = bp.condition ? ` condition: "${bp.condition}"` : "";
        const cond = opts.redact === false ? rawCond : redactContent(rawCond);
        return `${bp.id}: ${location} ${status} (hits: ${bp.hitCount})${cond}`;
      });
      return indent(lines.join("\n"), opts.indent ?? 0);
    },

    /**
     * Format a debug event as a string.
     */
    event(event: DebugEvent): string {
      const ts = event.timestamp instanceof Date
        ? event.timestamp.toISOString()
        : String(event.timestamp);
      return `[${ts}] ${event.type} thread=${event.threadId} location=${event.location}`;
    },

    /**
     * Format data as a JSON string.
     * @param data - Any JSON-serializable data
     * @param pretty - Whether to pretty-print with indentation (default: false)
     */
    json(data: unknown, pretty?: boolean): string {
      return JSON.stringify(data, null, pretty ? 2 : undefined);
    },

    /**
     * Format a table from headers and rows.
     * @example
     * ```
     * Name   | Type  | Value
     * -------+-------+------
     * count  | int   | 42
     * name   | string| hello
     * ```
     */
    table(headers: string[], rows: string[][], options?: FormatOptions): string {
      const opts = { ...defaultOptions, ...options };

      if (headers.length === 0) return "";

      // Rows (with pattern filtering and truncation)
      const pattern = opts.pattern;
      const filtered = pattern === undefined || pattern === ""
        ? rows
        : rows.filter((row) => row.some((cell) => matchesPattern(cell, pattern)));
      const maxRows = normalizeLimit(opts.maxRows ?? opts.limit, filtered.length);
      const displayRows = filtered.slice(0, Math.min(filtered.length, maxRows));
      const shownRows = opts.redact === false ? displayRows : displayRows.map((row) => row.map(redactContent));
      const omitted = filtered.length - displayRows.length;

      // Calculate column widths from visible rows only
      const widths = headers.map((h, i) =>
        Math.max(h.length, ...shownRows.map((r) => r[i]?.length ?? 0)),
      );

      const result: string[] = [];

      // Header
      const headerLine = headers
        .map((h, i) => h.padEnd(widths[i] ?? 0))
        .join(" | ");
      result.push(opts.color ? `\x1b[1m${headerLine}\x1b[0m` : headerLine);

      // Separator
      const separator = widths.map((w) => "-".repeat(w ?? 0)).join("-+-");
      result.push(separator);

      for (const row of shownRows) {
        const line = row
          .map((cell, i) => cell.padEnd(widths[i] ?? 0))
          .join(" | ");
        result.push(line);
      }
      if (omitted > 0) {
        result.push(`... [${omitted} rows omitted]`);
      }

      return indent(result.join("\n"), opts.indent ?? 0);
    },

    /**
     * Render a one-line summary of an auto-context for logs and polling.
     */
    summary(ctx: AutoContext, options?: FormatOptions): string {
      const status = ctx.thread ? (ctx.thread.isSuspended ? "paused" : "running") : "unknown";
      const threadId = ctx.thread?.id ?? "-";
      const location = ctx.location ? `${ctx.location.file}:${ctx.location.line}` : "-";
      const stack = ctx.stack?.length ?? 0;
      const locals = ctx.locals?.length ?? 0;
      const output = ctx.output?.length ?? 0;
      const threads = ctx.threads?.length ?? 0;
      const breakpoints = ctx.breakpoints?.length ?? 0;
      const base = `${status} thread=${threadId} location=${location} stack=${stack} locals=${locals} output=${output} threads=${threads} breakpoints=${breakpoints}`;
      const top = ctx.stack?.[0];
      const topPart = top === undefined ? "" : ` top=${top.method}@${top.location}:${top.line}`;
      const ids = ctx.breakpoints?.map((bp) => bp.id) ?? [];
      const bpPart = ids.length === 0 ? "" : ` breakpointIds=${ids.join(",")}`;
      const raw = `${base}${topPart}${bpPart}`;
      return options?.redact === false ? raw : redactContent(raw);
    },

    /**
     * Render an auto-context as a compact multi-line block with limits.
     */
    context(ctx: AutoContext, options?: ContextFormatOptions): string {
      const opts = { ...defaultOptions, ...options };
      const fields = opts.fields;
      const keep = (field: ContextSection): boolean =>
        fields === undefined || fields.length === 0 || fields.includes(field);
      const sections: string[] = [];

      if (keep("thread") && ctx.thread) {
        const t = ctx.thread;
        const status = t.isSuspended ? "SUSPENDED" : "RUNNING";
        sections.push(`Thread: ${t.id} - ${t.name} [${status}]`);
      }
      if (keep("location") && ctx.location) {
        sections.push(`Location: ${ctx.location.file}:${ctx.location.line} (${ctx.location.method})`);
      }
      if (keep("source") && ctx.sourceContext && ctx.sourceContext.length > 0) {
        const configured = opts.sourceLimit ?? opts.outputLimit ?? opts.limit;
        const limit = normalizeLimit(configured, ctx.sourceContext.length);
        const lines = ctx.sourceContext.slice(0, Math.min(ctx.sourceContext.length, limit));
        const shown = opts.redact === false ? lines : lines.map(redactContent);
        sections.push(`Source:\n${shown.map((line) => `  ${line}`).join("\n")}`);
      }
      if (keep("locals") && ctx.locals) {
        const body = this.variables(ctx.locals, {
          ...opts,
          limit: opts.localsLimit ?? opts.limit,
        });
        sections.push(`Variables:\n${body}`);
      }
      if (keep("stack") && ctx.stack) {
        const body = this.stack(ctx.stack, { ...opts, limit: opts.stackLimit ?? opts.limit });
        sections.push(`Stack:\n${body}`);
      }
      if (keep("output") && ctx.output && ctx.output.length > 0) {
        const limit = normalizeLimit(opts.outputLimit ?? opts.limit, ctx.output.length);
        const lines = ctx.output.slice(0, Math.min(ctx.output.length, limit));
        const shown = opts.redact === false ? lines : lines.map(redactContent);
        sections.push(`Output:\n${shown.map((line) => `  ${line}`).join("\n")}`);
      }
      if (keep("threads") && ctx.threads) {
        const body = this.threads(ctx.threads, {
          ...opts,
          limit: opts.threadsLimit ?? opts.limit,
        });
        sections.push(`Threads:\n${body}`);
      }
      if (keep("breakpoints") && ctx.breakpoints) {
        const body = this.breakpoints(ctx.breakpoints, opts);
        sections.push(`Breakpoints:\n${body}`);
      }

      if (sections.length === 0) return "(empty context)";
      return indent(sections.join("\n"), opts.indent ?? 0);
    },

    /**
     * Format any value as a text string (using a simple toString).
     */
    text(data: unknown): string {
      if (data === null) return "null";
      if (data === undefined) return "undefined";
      if (typeof data === "string") return data;
      if (typeof data === "object") {
        try {
          return JSON.stringify(data, null, 2);
        } catch {
          return String(data);
        }
      }
      return String(data);
    },
  } as const;
}