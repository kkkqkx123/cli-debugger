/**
 * Shared formatting core
 *
 * Pure, side-effect-free primitives shared by the CLI formatter
 * (`src/cli/formatter.ts`), the SDK string renderers (`src/sdk/format`) and
 * the perf report renderers (`src/perf/output`). Keeping truncation, pattern
 * matching and secret redaction here guarantees every output surface behaves
 * identically instead of drifting across copies.
 */

/** Maximum number of output lines rendered before truncation */
export const MAX_OUTPUT_LINES = 200;

/** Maximum length of a single value string */
export const MAX_VALUE_LENGTH = 500;

/** Maximum number of items in an array preview */
export const MAX_ARRAY_PREVIEW = 10;

/** Truncate a string to a maximum length, appending a marker */
export function truncateValue(val: string, maxLen = MAX_VALUE_LENGTH): string {
  if (val.length <= maxLen) return val;
  return val.slice(0, maxLen) + `... [truncated, ${val.length} chars total]`;
}

/** Truncate a list of lines keeping head and tail around an omission marker */
export function truncateLines(
  lines: string[],
  maxLines = MAX_OUTPUT_LINES,
): string[] {
  if (lines.length <= maxLines) return lines;
  if (maxLines <= 0) return [`... [${lines.length} lines omitted]`];
  const headCount = Math.floor(maxLines / 2);
  const tailCount = maxLines - headCount;
  const head = lines.slice(0, headCount);
  const tail = lines.slice(lines.length - tailCount);
  const omitted = lines.length - maxLines;
  return [...head, `... [${omitted} lines omitted]`, ...tail];
}

/** Normalize an optional limit into a safe non-negative integer */
export function normalizeLimit(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/** Whether a haystack contains the view pattern (empty pattern matches all) */
export function matchesPattern(
  haystack: string,
  pattern: string | undefined,
): boolean {
  if (pattern === undefined || pattern === "") return true;
  return haystack.includes(pattern);
}

/** Whether a variable name looks like it holds a secret */
export function isSensitiveKey(name: string): boolean {
  return /password|passwd|secret|token|credential|api[_-]?key|private[_-]?key|bearer|authorization/i.test(
    name,
  );
}

/** Remove home directories and credential fragments from displayed text */
export function redactContent(text: string): string {
  let out = text;
  const home = process.env["HOME"] ?? process.env["USERPROFILE"];
  if (home !== undefined && home !== "") {
    out = out.split(home).join("~");
  }
  // JDBC connection strings carry the password in the query string.
  out = out.replace(
    /(jdbc:[^?\s]*\?[^#\s]*?password=)[^&\s]+/gi,
    "$1[redacted]",
  );
  out = out.replace(
    /([?&](?:password|passwd|secret|token|credential|api[_-]?key|auth[_-]?token)=)[^&\s]+/gi,
    "$1[redacted]",
  );
  out = out.replace(
    /((?:password|passwd|secret|token|credential|api[_-]?key|private[_-]?key|bearer|authorization)["']?\s*[:=]\s*["']?)([^"',\s}]+)/gi,
    "$1[redacted]",
  );
  return out;
}

/** Recursively redact sensitive keys and credential fragments, keeping shape */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactContent(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      out[key] = isSensitiveKey(key) ? "[redacted]" : redactValue(entry);
    }
    return out;
  }
  return value;
}

/** Minimal shape needed to build a one-line context summary */
export interface SummaryContext {
  thread?: { id: string; isSuspended: boolean };
  location?: { file: string; line: number };
  stack?: Array<{ method: string; location: string; line: number }>;
  locals?: unknown[];
  output?: unknown[];
  threads?: unknown[];
  breakpoints?: Array<{ id: string }>;
}

/** Build a single-line machine-friendly summary of an auto-context (no redaction) */
export function summarizeContext(ctx: SummaryContext): string {
  const status = ctx.thread
    ? ctx.thread.isSuspended
      ? "paused"
      : "running"
    : "unknown";
  const threadId = ctx.thread?.id ?? "-";
  const location = ctx.location
    ? `${ctx.location.file}:${ctx.location.line}`
    : "-";
  const stack = ctx.stack?.length ?? 0;
  const locals = ctx.locals?.length ?? 0;
  const output = ctx.output?.length ?? 0;
  const threads = ctx.threads?.length ?? 0;
  const breakpoints = ctx.breakpoints?.length ?? 0;
  const base = `${status} thread=${threadId} location=${location} stack=${stack} locals=${locals} output=${output} threads=${threads} breakpoints=${breakpoints}`;
  const top = ctx.stack?.[0];
  const topPart =
    top === undefined ? "" : ` top=${top.method}@${top.location}:${top.line}`;
  const ids = ctx.breakpoints?.map((bp) => bp.id) ?? [];
  const bpPart = ids.length === 0 ? "" : ` breakpointIds=${ids.join(",")}`;
  return `${base}${topPart}${bpPart}`;
}
