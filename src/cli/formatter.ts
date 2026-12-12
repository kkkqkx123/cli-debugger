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
  redact?: boolean;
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

/** Whether secret redaction applies; enabled unless explicitly disabled */
function controlRedact(): boolean {
  return formatControl.redact !== false;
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
  /** Maximum source context lines shown */
  sourceLimit?: number;
  /** Maximum program output lines shown; source inherits this when sourceLimit is absent */
  outputLimit?: number;
  /** Maximum length of a single variable value (default: 500) */
  maxValueLength?: number;
  /** Maximum items in an array preview (default: 10) */
  maxArrayPreview?: number;
  /** Case-sensitive substring filter applied to locals, stack and threads */
  pattern?: string;
  /** Disable ANSI colors for this write only */
  noColor?: boolean;
  /** Disable secret redaction for this write only (redaction is on by default) */
  redact?: boolean;
}

/** Row limit and pattern filter for table output; limits take rows from the head */
export interface TableView {
  limit?: number;
  /** Case-sensitive substring filter matched against any cell */
  pattern?: string;
  /** Disable ANSI colors for this write only */
  noColor?: boolean;
  /** Disable secret redaction for this write only (redaction is on by default) */
  redact?: boolean;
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
  if (maxLines <= 0) return [`... [${lines.length} lines omitted]`];
  const headCount = Math.floor(maxLines / 2);
  const tailCount = maxLines - headCount;
  const head = lines.slice(0, headCount);
  const tail = lines.slice(lines.length - tailCount);
  const omitted = lines.length - maxLines;
  return [...head, `... [${omitted} lines omitted]`, ...tail];
}

/**
 * Truncate variable values for display, redacting secrets first
 */
function truncateVariables(vars: Array<{ name: string; type: string; value: unknown; isNull: boolean; isPrimitive?: boolean }>, maxValue = MAX_VALUE_LENGTH, maxArray = MAX_ARRAY_PREVIEW, redact = true): Array<{ name: string; type: string; value: unknown; isNull: boolean; isPrimitive?: boolean }> {
  return vars.map((v) => {
    if (v.isNull) return v;
    if (redact && isSensitiveKey(v.name)) return { ...v, value: "[redacted]" };
    if (typeof v.value === "string") {
      const cleaned = redact ? redactContent(v.value) : v.value;
      if (cleaned.length > maxValue) return { ...v, value: truncateValue(cleaned, maxValue) };
      if (cleaned !== v.value) return { ...v, value: cleaned };
      return v;
    }
    if (Array.isArray(v.value)) {
      const cleanedItems = redact ? (redactDeepValue(v.value) as unknown[]) : v.value;
      if (cleanedItems.length > maxArray) {
        const items = cleanedItems.slice(0, maxArray);
        return { ...v, value: [...items, `... [${cleanedItems.length - maxArray} more items]`] };
      }
      if (cleanedItems.some((item, i) => item !== (v.value as unknown[])[i])) {
        return { ...v, value: cleanedItems };
      }
      return v;
    }
    if (typeof v.value === "object" && v.value !== null) {
      if (!redact) return v;
      return { ...v, value: redactDeepValue(v.value) };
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

/** Render a variable value for text output without losing object shape */
function stringifyDisplayValue(value: unknown, maxValue: number): string {
  if (typeof value === "string") return truncateValue(value, maxValue);
  if (typeof value === "object" && value !== null) {
    try {
      return truncateValue(JSON.stringify(value), maxValue);
    } catch {
      return truncateValue(String(value), maxValue);
    }
  }
  return truncateValue(String(value), maxValue);
}

/** Resolve per-write value caps, treating missing or negative input as the default */
function resolveValueCaps(view: ContextView): { maxValue: number; maxArray: number } {
  return {
    maxValue: normalizeLimit(view.maxValueLength, MAX_VALUE_LENGTH) || MAX_VALUE_LENGTH,
    maxArray: normalizeLimit(view.maxArrayPreview, MAX_ARRAY_PREVIEW) || MAX_ARRAY_PREVIEW,
  };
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
    const configured = view.sourceLimit ?? view.outputLimit;
    const limit = normalizeLimit(configured, MAX_OUTPUT_LINES);
    out.sourceContext = ctx.sourceContext.slice(0, Math.min(ctx.sourceContext.length, limit));
  }
  if (keep("locals") && ctx.locals !== undefined) {
    const limit = normalizeLimit(view.localsLimit, ctx.locals.length);
    const filtered = pattern === undefined || pattern === ""
      ? ctx.locals
      : ctx.locals.filter((v) =>
        matchesPattern(v.name, pattern) ||
        matchesPattern(v.type, pattern) ||
        matchesPattern(String(v.value), pattern),
      );
    out.locals = filtered.slice(0, Math.min(filtered.length, limit));
  }
  if (keep("stack") && ctx.stack !== undefined) {
    const limit = normalizeLimit(view.stackLimit, ctx.stack.length);
    const filtered = pattern === undefined || pattern === ""
      ? ctx.stack
      : ctx.stack.filter((f) => matchesPattern(f.method, pattern) || matchesPattern(`${f.location}:${f.line}`, pattern));
    out.stack = filtered.slice(0, Math.min(filtered.length, limit));
  }
  if (keep("output") && ctx.output !== undefined) {
    const limit = normalizeLimit(view.outputLimit, MAX_OUTPUT_LINES);
    out.output = ctx.output.slice(0, Math.min(ctx.output.length, limit));
  }
  if (keep("threads") && ctx.threads !== undefined) {
    const limit = normalizeLimit(view.threadsLimit, ctx.threads.length);
    const filtered = pattern === undefined || pattern === ""
      ? ctx.threads
      : ctx.threads.filter((t) => matchesPattern(t.id, pattern) || matchesPattern(t.name, pattern) || matchesPattern(t.state, pattern));
    out.threads = filtered.slice(0, Math.min(filtered.length, limit));
  }
  if (keep("breakpoints") && ctx.breakpoints !== undefined) {
    out.breakpoints = pattern === undefined || pattern === ""
      ? ctx.breakpoints
      : ctx.breakpoints.filter((bp) =>
        matchesPattern(bp.id, pattern) ||
        matchesPattern(bp.location, pattern) ||
        matchesPattern(bp.condition ?? "", pattern),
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
  const base = `${status} thread=${threadId} location=${location} stack=${stack} locals=${locals} output=${output} threads=${threads} breakpoints=${breakpoints}`;
  const top = ctx.stack?.[0];
  const topPart = top === undefined ? "" : ` top=${top.method}@${top.location}:${top.line}`;
  const ids = ctx.breakpoints?.map((bp) => bp.id) ?? [];
  const bpPart = ids.length === 0 ? "" : ` breakpointIds=${ids.join(",")}`;
  return `${base}${topPart}${bpPart}`;
}

/** Formatted output writer */
export function writeContext(ctx: AutoContext, mode: OutputMode, view: ContextView = {}): void {
  const filtered = applyContextView(ctx, view);
  const colorEnabled = view.noColor === true ? false : useColor();
  const redact = view.redact ?? controlRedact();
  if (mode === "json") {
    writeJsonContext(filtered, view, redact);
  } else {
    writeTextContext(filtered, view, colorEnabled, redact);
  }
}

/** Write a one-line summary instead of the full auto-context */
export function writeSummary(ctx: AutoContext, mode: OutputMode, noColor?: boolean): void {
  const colorEnabled = noColor === true ? false : useColor();
  const redact = controlRedact();
  const renderText = (): string => {
    const raw = summarizeContext(ctx);
    return redact ? redactContent(raw) : raw;
  };
  if (mode === "json") {
    const top = ctx.stack?.[0];
    const ids = ctx.breakpoints?.map((bp) => bp.id) ?? [];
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
      ...(top === undefined ? {} : { top: `${top.method}@${top.location}:${top.line}` }),
      ...(ids.length === 0 ? {} : { breakpointIds: ids }),
    };
    process.stdout.write(JSON.stringify(payload) + "\n");
  } else if (colorEnabled) {
    process.stdout.write(renderText() + "\n");
  } else {
    process.stdout.write(stripAnsi(renderText()) + "\n");
  }
}

function writeJsonContext(ctx: AutoContext, view: ContextView, redact: boolean): void {
  const output: Record<string, unknown> = {};
  const caps = resolveValueCaps(view);
  const cleanLines = (lines: string[]): string[] => {
    const cleaned = redact ? lines.map(redactContent) : lines;
    return cleaned.slice(0, MAX_OUTPUT_LINES);
  };
  const cleanFrame = (frame: { method: string; location: string }): { method: string; location: string } => redact
    ? { method: redactContent(frame.method), location: redactContent(frame.location) }
    : { method: frame.method, location: frame.location };

  if (ctx.thread) {
    output["thread"] = redact ? { ...ctx.thread, name: redactContent(ctx.thread.name) } : ctx.thread;
  }
  if (ctx.location) {
    output["location"] = redact
      ? { ...ctx.location, file: redactContent(ctx.location.file), method: redactContent(ctx.location.method) }
      : ctx.location;
  }
  if (ctx.sourceContext) {
    output["sourceContext"] = cleanLines(ctx.sourceContext);
  }
  if (ctx.locals) {
    output["locals"] = truncateVariables(ctx.locals, caps.maxValue, caps.maxArray, redact);
  }
  if (ctx.stack) {
    output["stack"] = redact ? ctx.stack.map((f) => ({ ...f, ...cleanFrame(f) })) : ctx.stack;
  }
  if (ctx.output && ctx.output.length > 0) {
    output["output"] = cleanLines(ctx.output);
  }
  if (ctx.threads) {
    output["threads"] = redact ? ctx.threads.map((t) => ({ ...t, name: redactContent(t.name) })) : ctx.threads;
  }
  if (ctx.breakpoints) {
    output["breakpoints"] = redact
      ? ctx.breakpoints.map((bp) => ({
        ...bp,
        location: redactContent(bp.location),
        ...(bp.condition === undefined ? {} : { condition: redactContent(bp.condition) }),
      }))
      : ctx.breakpoints;
  }

  process.stdout.write(JSON.stringify(output, null, 2) + "\n");
}

function writeTextContext(ctx: AutoContext, view: ContextView, colorEnabled = true, redact = true): void {
  let buffer = "";
  const caps = resolveValueCaps(view);
  const cleanLines = (lines: string[]): string[] => redact ? lines.map(redactContent) : lines;
  const out = (text: string) => {
    buffer += text;
  };

  // Thread info
  if (ctx.thread) {
    const t = ctx.thread;
    const status = t.isSuspended ? "SUSPENDED" : "RUNNING";
    const name = redact ? redactContent(t.name) : t.name;
    out(`\x1b[1mThread:\x1b[0m ${t.id} - ${name} [${status}]\n`);
  }

  // Location
  if (ctx.location) {
    const loc = ctx.location;
    const file = redact ? redactContent(loc.file) : loc.file;
    const method = redact ? redactContent(loc.method) : loc.method;
    out(`\x1b[1mLocation:\x1b[0m ${file}:${loc.line} (${method})\n`);
  }

  // Source context
  if (ctx.sourceContext && ctx.sourceContext.length > 0) {
    out(`\x1b[1mSource:\x1b[0m\n`);
    const lines = truncateLines(cleanLines(ctx.sourceContext));
    for (const line of lines) {
      out(`  ${line}\n`);
    }
  }

  // Locals
  if (ctx.locals && ctx.locals.length > 0) {
    out(`\x1b[1mVariables:\x1b[0m\n`);
    const truncated = truncateVariables(ctx.locals, caps.maxValue, caps.maxArray, redact);
    for (const v of truncated) {
      const val = v.isNull ? "\x1b[31mnull\x1b[0m" : stringifyDisplayValue(v.value, caps.maxValue);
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
        const method = redact ? redactContent(f.method) : f.method;
        const location = redact ? redactContent(f.location) : f.location;
        out(`${marker} #${i} ${method} at ${location}:${f.line}\n`);
      }
    }
  } else if (ctx.stack) {
    out(`\x1b[1mStack:\x1b[0m (empty)\n`);
  }

  // Output
  if (ctx.output && ctx.output.length > 0) {
    out(`\x1b[1mOutput:\x1b[0m\n`);
    const outputLines = truncateLines(cleanLines(ctx.output));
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
      const name = redact ? redactContent(t.name) : t.name;
      out(`${marker} ${t.id}: ${name} [${status}]\n`);
    }
  }

  // Breakpoints
  if (ctx.breakpoints && ctx.breakpoints.length > 0) {
    out(`\x1b[1mBreakpoints:\x1b[0m\n`);
    for (const bp of ctx.breakpoints) {
      const status = bp.enabled ? "\x1b[32menabled\x1b[0m" : "\x1b[31mdisabled\x1b[0m";
      const location = redact ? redactContent(bp.location) : bp.location;
      out(`  ${bp.id}: ${location} ${status} (hits: ${bp.hitCount})\n`);
    }
  }

  process.stdout.write(colorEnabled ? buffer : stripAnsi(buffer));
}

/** Write a simple message; JSON mode carries a type discriminator */
export function writeMessage(msg: string, mode: OutputMode): void {
  if (mode === "json") {
    process.stdout.write(JSON.stringify({ type: "message", message: msg }) + "\n");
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
  /** String APIError code or daemon-style string code */
  code?: string;
  /** @deprecated Numeric APIError legacy code (JSON `errorCode` for compat) */
  numericCode?: number;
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
   * JSON mode emits `{type:"error", errorType?, errorCode?, code?, message}`:
   * `errorCode` keeps the numeric legacy code for APIErrors (script
   * compatibility) and `code` carries the string form.
   */
export function writeError(msg: string, mode: OutputMode, detail?: WriteErrorDetail): void {
  process.exitCode = 1;
  if (mode === "json") {
    const payload: Record<string, unknown> = { type: "error", message: msg };
    if (detail?.type !== undefined) payload["errorType"] = detail.type;
    if (detail?.code !== undefined) payload["code"] = detail.code;
    if (detail?.numericCode !== undefined) payload["errorCode"] = detail.numericCode;
    else if (detail?.code !== undefined) payload["errorCode"] = detail.code;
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
    detail = { type: err.type, code: err.code, numericCode: err.numericCode };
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

/** Convert a human-readable result label into a machine-safe camelCase key */
export function toMachineKey(key: string): string {
  const parts = key
    .trim()
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0);
  if (parts.length === 0) return "value";
  return parts
    .map((part, index) =>
      index === 0
        ? part.toLowerCase()
        : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase(),
    )
    .join("");
}

/** Write a result value */
export function writeResult(key: string, value: unknown, mode: OutputMode): void {
  if (mode === "json") {
    // Emit a typed NDJSON event so labels with spaces never become JSON keys.
    process.stdout.write(
      JSON.stringify({ type: "result", key: toMachineKey(key), value }) + "\n",
    );
  } else if (useColor()) {
    process.stdout.write(`\x1b[1m${key}:\x1b[0m ${String(value)}\n`);
  } else {
    process.stdout.write(`${key}: ${String(value)}\n`);
  }
}

/** Write a table; limits take rows from the head, JSON stays free of omission markers */
export function writeTable(
  headers: string[],
  rows: string[][],
  mode: OutputMode,
  view: TableView = {},
): void {
  const displayRows = applyTableView(rows, view);
  const redact = view.redact ?? controlRedact();
  const shownRows = redact ? displayRows.map((row) => row.map(redactContent)) : displayRows;
  if (mode === "json") {
    const data = shownRows.map((row) =>
      Object.fromEntries(headers.map((h, i) => [h, row[i] ?? ""])),
    );
    process.stdout.write(JSON.stringify(data) + "\n");
    return;
  }

  // Calculate column widths from visible rows only
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...shownRows.map((r) => r[i]?.length ?? 0)),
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
  for (const row of shownRows) {
    const line = row
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join(" | ");
    buffer += line + "\n";
  }

  const filteredTotal = view.pattern === undefined || view.pattern === ""
    ? rows.length
    : rows.filter((row) => row.some((cell) => matchesPattern(cell, view.pattern))).length;
  const omitted = filteredTotal - displayRows.length;
  if (omitted > 0) {
    buffer += `... [${omitted} rows omitted]\n`;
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
