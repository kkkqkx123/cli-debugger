/**
 * Auto-context formatter
 *
 * Handles formatting of debug context for both JSON and text output modes.
 * Supports the auto-context pattern where every command returns full context.
 */

import type { AutoContext } from "../session/manager.js";
import type { OutputMode } from "../session/manager.js";
import { APIError, ErrorType, formatErrorSummary, isPerfErrorLike } from "../protocol/errors.js";

// ─── Format Control ─────────────────────────────────────────────────────────

/** Global format control set once from CLI flags */
interface FormatControl {
  noColor?: boolean;
}

let formatControl: FormatControl = {};

/** Set global format control (called from CLI entry before actions run) */
export function setFormatControl(control: FormatControl): void {
  formatControl = { ...control };
}

/** Whether ANSI colors may be used for text output */
function useColor(): boolean {
  if (formatControl.noColor === true) return false;
  if (process.env["NO_COLOR"] !== undefined) return false;
  return true;
}

/** Remove ANSI escape sequences from text */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

// ─── View Options ───────────────────────────────────────────────────────────

/** Selectable auto-context sections */
export type ContextField =
  | "thread"
  | "location"
  | "source"
  | "locals"
  | "stack"
  | "output"
  | "threads"
  | "breakpoints";

/** Field selection and per-section limits for auto-context output */
export interface ContextView {
  fields?: ContextField[];
  stackLimit?: number;
  localsLimit?: number;
  threadsLimit?: number;
  outputLimit?: number;
  /** Case-sensitive substring filter applied to locals, stack and threads */
  pattern?: string;
  /** Disable ANSI colors for this write only */
  noColor?: boolean;
}

/** Row limit and pattern filter for table output */
export interface TableView {
  limit?: number;
  /** Case-sensitive substring filter matched against any cell */
  pattern?: string;
  /** Disable ANSI colors for this write only */
  noColor?: boolean;
}

// ─── Truncation Strategy ────────────────────────────────────────────────────

/** Maximum number of output lines to display */
const MAX_OUTPUT_LINES = 200;

/** Maximum length of a single value string */
const MAX_VALUE_LENGTH = 500;

/** Maximum number of items in an array preview */
const MAX_ARRAY_PREVIEW = 10;

/**
 * Truncate a string value to a maximum length
 */
function truncateValue(val: string, maxLen = MAX_VALUE_LENGTH): string {
  if (val.length <= maxLen) return val;
  return val.slice(0, maxLen) + `... [truncated, ${val.length} chars total]`;
}

/**
 * Truncate an array of output lines to a maximum count
 */
function truncateLines(lines: string[], maxLines = MAX_OUTPUT_LINES): string[] {
  if (lines.length <= maxLines) return lines;
  const head = lines.slice(0, maxLines / 2);
  const tail = lines.slice(lines.length - maxLines / 2);
  const omitted = lines.length - maxLines;
  return [...head, `... [${omitted} lines omitted]`, ...tail];
}

/**
 * Truncate variable values for display
 */
function truncateVariables(vars: Array<{ name: string; type: string; value: unknown; isNull: boolean; isPrimitive?: boolean }>): Array<{ name: string; type: string; value: unknown; isNull: boolean; isPrimitive?: boolean }> {
  return vars.map((v) => {
    if (v.isNull) return v;
    // Truncate long string values
    if (typeof v.value === "string" && v.value.length > MAX_VALUE_LENGTH) {
      return { ...v, value: truncateValue(v.value) };
    }
    // Truncate array previews
    if (Array.isArray(v.value) && v.value.length > MAX_ARRAY_PREVIEW) {
      const items = v.value.slice(0, MAX_ARRAY_PREVIEW);
      return { ...v, value: [...items, `... [${v.value.length - MAX_ARRAY_PREVIEW} more items]`] };
    }
    return v;
  });
}

/** Normalize an optional limit into a safe non-negative integer */
function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/** Whether a haystack contains the view pattern (empty pattern matches all) */
function matchesPattern(haystack: string, pattern: string | undefined): boolean {
  if (pattern === undefined || pattern === "") return true;
  return haystack.includes(pattern);
}

/** Apply field selection, limits and pattern filtering to an auto-context */
function applyContextView(ctx: AutoContext, view: ContextView): AutoContext {
  const fields = view.fields;
  const pattern = view.pattern;
  const out: AutoContext = {};

  const keep = (field: ContextField): boolean =>
    fields === undefined || fields.length === 0 || fields.includes(field);

  if (keep("thread") && ctx.thread !== undefined) {
    out.thread = ctx.thread;
  }
  if (keep("location") && ctx.location !== undefined) {
    out.location = ctx.location;
  }
  if (keep("source") && ctx.sourceContext !== undefined) {
    const limit = normalizeLimit(view.outputLimit, ctx.sourceContext.length);
    out.sourceContext = ctx.sourceContext.slice(0, Math.min(ctx.sourceContext.length, limit));
  }
  if (keep("locals") && ctx.locals !== undefined) {
    const limit = normalizeLimit(view.localsLimit, ctx.locals.length);
    const filtered = pattern === undefined || pattern === ""
      ? ctx.locals
      : ctx.locals.filter((v) =>
        matchesPattern(`${v.name} ${v.type} ${String(v.value)}`, pattern),
      );
    out.locals = filtered.slice(0, Math.min(filtered.length, limit));
  }
  if (keep("stack") && ctx.stack !== undefined) {
    const limit = normalizeLimit(view.stackLimit, ctx.stack.length);
    const filtered = pattern === undefined || pattern === ""
      ? ctx.stack
      : ctx.stack.filter((f) => matchesPattern(`${f.method} ${f.location}:${f.line}`, pattern));
    out.stack = filtered.slice(0, Math.min(filtered.length, limit));
  }
  if (keep("output") && ctx.output !== undefined) {
    const limit = normalizeLimit(view.outputLimit, ctx.output.length);
    out.output = ctx.output.slice(0, Math.min(ctx.output.length, limit));
  }
  if (keep("threads") && ctx.threads !== undefined) {
    const limit = normalizeLimit(view.threadsLimit, ctx.threads.length);
    const filtered = pattern === undefined || pattern === ""
      ? ctx.threads
      : ctx.threads.filter((t) => matchesPattern(`${t.id} ${t.name} ${t.state}`, pattern));
    out.threads = filtered.slice(0, Math.min(filtered.length, limit));
  }
  if (keep("breakpoints") && ctx.breakpoints !== undefined) {
    out.breakpoints = pattern === undefined || pattern === ""
      ? ctx.breakpoints
      : ctx.breakpoints.filter((bp) =>
        matchesPattern(`${bp.id} ${bp.location} ${bp.condition ?? ""}`, pattern),
      );
  }

  return out;
}

/** Apply row limit and pattern filtering to table rows */
function applyTableView(rows: string[][], view: TableView): string[][] {
  const pattern = view.pattern;
  const filtered = pattern === undefined || pattern === ""
    ? rows
    : rows.filter((row) => row.some((cell) => matchesPattern(cell, pattern)));
  const limit = normalizeLimit(view.limit, filtered.length);
  return filtered.slice(0, Math.min(filtered.length, limit));
}

/** One-line machine-friendly summary of an auto-context */
export function summarizeContext(ctx: AutoContext): string {
  const status = ctx.thread ? (ctx.thread.isSuspended ? "paused" : "running") : "unknown";
  const threadId = ctx.thread?.id ?? "-";
  const location = ctx.location ? `${ctx.location.file}:${ctx.location.line}` : "-";
  const stack = ctx.stack?.length ?? 0;
  const locals = ctx.locals?.length ?? 0;
  const output = ctx.output?.length ?? 0;
  const threads = ctx.threads?.length ?? 0;
  const breakpoints = ctx.breakpoints?.length ?? 0;
  return `${status} thread=${threadId} location=${location} stack=${stack} locals=${locals} output=${output} threads=${threads} breakpoints=${breakpoints}`;
}

/** Formatted output writer */
export function writeContext(ctx: AutoContext, mode: OutputMode, view: ContextView = {}): void {
  const filtered = applyContextView(ctx, view);
  const colorEnabled = view.noColor === true ? false : useColor();
  if (mode === "json") {
    writeJsonContext(filtered);
  } else {
    writeTextContext(filtered, colorEnabled);
  }
}

/** Write a one-line summary instead of the full auto-context */
export function writeSummary(ctx: AutoContext, mode: OutputMode): void {
  if (mode === "json") {
    const payload = {
      type: "summary",
      status: ctx.thread ? (ctx.thread.isSuspended ? "paused" : "running") : "unknown",
      threadId: ctx.thread?.id,
      location: ctx.location,
      stack: ctx.stack?.length ?? 0,
      locals: ctx.locals?.length ?? 0,
      output: ctx.output?.length ?? 0,
      threads: ctx.threads?.length ?? 0,
      breakpoints: ctx.breakpoints?.length ?? 0,
    };
    process.stdout.write(JSON.stringify(payload) + "\n");
  } else if (useColor()) {
    process.stdout.write(summarizeContext(ctx) + "\n");
  } else {
    process.stdout.write(stripAnsi(summarizeContext(ctx)) + "\n");
  }
}

function writeJsonContext(ctx: AutoContext): void {
  const output: Record<string, unknown> = {};

  if (ctx.thread) {
    output["thread"] = ctx.thread;
  }
  if (ctx.location) {
    output["location"] = ctx.location;
  }
  if (ctx.sourceContext) {
    output["sourceContext"] = truncateLines(ctx.sourceContext);
  }
  if (ctx.locals) {
    output["locals"] = truncateVariables(ctx.locals);
  }
  if (ctx.stack) {
    output["stack"] = ctx.stack;
  }
  if (ctx.output && ctx.output.length > 0) {
    output["output"] = truncateLines(ctx.output);
  }
  if (ctx.threads) {
    output["threads"] = ctx.threads;
  }
  if (ctx.breakpoints) {
    output["breakpoints"] = ctx.breakpoints;
  }

  process.stdout.write(JSON.stringify(output, null, 2) + "\n");
}

function writeTextContext(ctx: AutoContext, colorEnabled = true): void {
  let buffer = "";
  const out = (text: string) => {
    buffer += text;
  };

  // Thread info
  if (ctx.thread) {
    const t = ctx.thread;
    const status = t.isSuspended ? "SUSPENDED" : "RUNNING";
    out(`\x1b[1mThread:\x1b[0m ${t.id} - ${t.name} [${status}]\n`);
  }

  // Location
  if (ctx.location) {
    const loc = ctx.location;
    out(`\x1b[1mLocation:\x1b[0m ${loc.file}:${loc.line} (${loc.method})\n`);
  }

  // Source context
  if (ctx.sourceContext && ctx.sourceContext.length > 0) {
    out(`\x1b[1mSource:\x1b[0m\n`);
    const lines = truncateLines(ctx.sourceContext);
    for (const line of lines) {
      out(`  ${line}\n`);
    }
    if (lines.length > ctx.sourceContext.length) {
      // Truncation occurred - a summary line was appended
    }
  }

  // Locals
  if (ctx.locals && ctx.locals.length > 0) {
    out(`\x1b[1mVariables:\x1b[0m\n`);
    const truncated = truncateVariables(ctx.locals);
    for (const v of truncated) {
      const val = v.isNull ? "\x1b[31mnull\x1b[0m" : truncateValue(String(v.value));
      out(`  \x1b[90m${v.type}\x1b[0m ${v.name} = ${val}\n`);
    }
  } else if (ctx.locals) {
    out(`\x1b[1mVariables:\x1b[0m (none)\n`);
  }

  // Stack
  if (ctx.stack && ctx.stack.length > 0) {
    out(`\x1b[1mStack:\x1b[0m\n`);
    for (let i = 0; i < ctx.stack.length; i++) {
      const f = ctx.stack[i];
      if (f) {
        const marker = i === 0 ? " \x1b[33m->\x1b[0m" : "   ";
        out(`${marker} #${i} ${f.method} at ${f.location}:${f.line}\n`);
      }
    }
  } else if (ctx.stack) {
    out(`\x1b[1mStack:\x1b[0m (empty)\n`);
  }

  // Output
  if (ctx.output && ctx.output.length > 0) {
    out(`\x1b[1mOutput:\x1b[0m\n`);
    const outputLines = truncateLines(ctx.output);
    for (const line of outputLines) {
      out(`  ${line}\n`);
    }
  }

  // Threads
  if (ctx.threads && ctx.threads.length > 0) {
    out(`\x1b[1mThreads:\x1b[0m\n`);
    for (const t of ctx.threads) {
      const marker = ctx.thread && t.id === ctx.thread.id ? " \x1b[33m*\x1b[0m" : "  ";
      const status = t.isSuspended ? "SUSPENDED" : "RUNNING";
      out(`${marker} ${t.id}: ${t.name} [${status}]\n`);
    }
  }

  // Breakpoints
  if (ctx.breakpoints && ctx.breakpoints.length > 0) {
    out(`\x1b[1mBreakpoints:\x1b[0m\n`);
    for (const bp of ctx.breakpoints) {
      const status = bp.enabled ? "\x1b[32menabled\x1b[0m" : "\x1b[31mdisabled\x1b[0m";
      out(`  ${bp.id}: ${bp.location} ${status} (hits: ${bp.hitCount})\n`);
    }
  }

  process.stdout.write(colorEnabled ? buffer : stripAnsi(buffer));
}

/** Write a simple message */
export function writeMessage(msg: string, mode: OutputMode): void {
  if (mode === "json") {
    process.stdout.write(JSON.stringify({ message: msg }) + "\n");
  } else if (useColor()) {
    process.stdout.write(msg + "\n");
  } else {
    process.stdout.write(stripAnsi(msg) + "\n");
  }
}

/** Write an error message */
/** Optional structured error fields surfaced in writeError output */
export interface WriteErrorDetail {
  /** ErrorType of an APIError (e.g. "input", "connection") */
  type?: string;
  /** Numeric APIError code or daemon-style string code */
  code?: number | string;
}

/** Exit codes per ErrorType for scripted/CI usage */
const ERROR_EXIT_CODES: Record<ErrorType, number> = {
  [ErrorType.InputError]: 1,
  [ErrorType.ConnectionError]: 2,
  [ErrorType.ProtocolError]: 3,
  [ErrorType.CommandError]: 4,
  [ErrorType.InternalError]: 5,
};

/** Exit code used when the error shape carries no ErrorType */
const DEFAULT_ERROR_EXIT_CODE = 1;

/**
 * Write an error to stderr, keeping stdout clean for result piping.
 * JSON mode emits `{type:"error", errorType?, errorCode?, message}`.
 */
export function writeError(msg: string, mode: OutputMode, detail?: WriteErrorDetail): void {
  process.exitCode = 1;
  if (mode === "json") {
    const payload: Record<string, unknown> = { type: "error", message: msg };
    if (detail?.type !== undefined) payload["errorType"] = detail.type;
    if (detail?.code !== undefined) payload["errorCode"] = detail.code;
    process.stderr.write(JSON.stringify(payload) + "\n");
  } else if (detail) {
    const tag = `[${detail.type ?? "error"}:${detail.code ?? "?"}]`;
    if (useColor()) {
      process.stderr.write(`\x1b[31mError:\x1b[0m ${tag} ${msg}\n`);
    } else {
      process.stderr.write(`Error: ${tag} ${msg}\n`);
    }
  } else if (useColor()) {
    process.stderr.write(`\x1b[31mError:\x1b[0m ${msg}\n`);
  } else {
    process.stderr.write(`Error: ${msg}\n`);
  }
}

/**
 * Write an unknown error value with structural detail when available.
 * Recognizes APIError (type/code), PerfError-like values (code) and
 * daemon-style coded errors (DaemonError/LaunchError/IpcCommandError);
 * falls back to plain writeError otherwise. Sets process.exitCode based
 * on the ErrorType so scripts can branch on the failure class.
 */
export function writeCliError(err: unknown, mode: OutputMode, prefix?: string): void {
  const summary = formatErrorSummary(err);
  const label = prefix ? `${prefix}: ${summary}` : summary;

  let detail: WriteErrorDetail | undefined;
  let exitCode = DEFAULT_ERROR_EXIT_CODE;

  if (err instanceof APIError) {
    detail = { type: err.type, code: err.code };
    exitCode = ERROR_EXIT_CODES[err.type] ?? DEFAULT_ERROR_EXIT_CODE;
  } else if (isPerfErrorLike(err)) {
    detail = { type: err.type, code: err.code };
  } else if (err instanceof Error && typeof (err as { code?: unknown }).code === "string") {
    detail = { code: (err as { code?: unknown }).code as string };
  }

  writeError(label, mode, detail);
  process.exitCode = exitCode;
}

/** Write success message */
export function writeSuccess(msg: string, mode: OutputMode): void {
  if (mode === "json") {
    process.stdout.write(
      JSON.stringify({ type: "success", message: msg }) + "\n",
    );
  } else if (useColor()) {
    process.stdout.write(`\x1b[32m${msg}\x1b[0m\n`);
  } else {
    process.stdout.write(msg + "\n");
  }
}

/** Write a result value */
export function writeResult(key: string, value: unknown, mode: OutputMode): void {
  if (mode === "json") {
    process.stdout.write(JSON.stringify({ [key]: value }) + "\n");
  } else if (useColor()) {
    process.stdout.write(`\x1b[1m${key}:\x1b[0m ${String(value)}\n`);
  } else {
    process.stdout.write(`${key}: ${String(value)}\n`);
  }
}

/** Write a table */
export function writeTable(
  headers: string[],
  rows: string[][],
  mode: OutputMode,
  view: TableView = {},
): void {
  const displayRows = applyTableView(rows, view);
  if (mode === "json") {
    const data = displayRows.map((row) =>
      Object.fromEntries(headers.map((h, i) => [h, row[i] ?? ""])),
    );
    process.stdout.write(JSON.stringify(data) + "\n");
    return;
  }

  // Calculate column widths
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...displayRows.map((r) => r[i]?.length ?? 0)),
  );

  let buffer = "";
  // Header
  const headerLine = headers
    .map((h, i) => h.padEnd(widths[i] ?? 0))
    .join(" | ");
  buffer += `${headerLine}\n`;

  // Separator
  const separator = widths.map((w) => "-".repeat(w ?? 0)).join("-+-");
  buffer += separator + "\n";

  // Rows
  for (const row of displayRows) {
    const line = row
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join(" | ");
    buffer += line + "\n";
  }

  const colorEnabled = view.noColor === true ? false : useColor();
  if (!colorEnabled) {
    process.stdout.write(stripAnsi(buffer));
    return;
  }
  const lines = buffer.split("\n");
  const header = lines[0] ?? "";
  const rest = lines.slice(1).join("\n");
  process.stdout.write(`\x1b[1m${header}\x1b[0m\n${rest}`);
}
