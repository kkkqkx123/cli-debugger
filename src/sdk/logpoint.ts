/**
 * Logpoint helpers
 *
 * Logpoints are breakpoints that do not stop the debuggee: when hit they
 * render a message (with `{expression}` placeholders evaluated against the
 * current scope) into the SDK output buffer and then automatically continue.
 *
 * This module contains the pure formatting/tokenizing helpers and the public
 * logpoint types so they can be unit tested without a live debug session.
 */

/** Options for creating a logpoint */
export interface LogpointOptions {
  /** Breakpoint location associated with the logpoint */
  location: string;
  /** Message template; `{expr}` placeholders are evaluated in the current frame */
  message: string;
  /** Optional breakpoint condition */
  condition?: string;
  /** Optional stop count (protocol dependent) */
  hitCount?: number;
}

/** Handle returned by a logpoint for cancellation */
export interface LogpointHandle {
  /** Underlying protocol breakpoint ID */
  breakpointId: string;
  /** Breakpoint location */
  location: string;
  /** Message template */
  message: string;
  /** Remove the logpoint and its underlying breakpoint */
  cancel(): Promise<void>;
}

const ESCAPED_OPEN = "\u0000LO";
const ESCAPED_CLOSE = "\u0000LC";

/**
 * Extract unique `{expression}` tokens from a message template.
 * Escaped braces (`{{` / `}}`) are ignored.
 *
 * @param template - Message template
 * @returns Ordered, de-duplicated token names
 */
export function extractTemplateTokens(template: string): string[] {
  const prepared = template.replace(/\{\{/g, "").replace(/\}\}/g, "");
  const tokens: string[] = [];
  const regex = /\{([^{}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(prepared)) !== null) {
    const token = match[1]?.trim() ?? "";
    if (token.length > 0 && !tokens.includes(token)) {
      tokens.push(token);
    }
  }
  return tokens;
}

function stringifyValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * Render a logpoint message template using resolved placeholder values.
 *
 * - `{name}` is replaced with `values[name]` when known, otherwise kept as-is.
 * - `{{` and `}}` are unescaped to literal `{` and `}`.
 *
 * @param template - Message template
 * @param values - Resolved placeholder values
 * @returns Rendered message
 */
export function formatLogpointMessage(
  template: string,
  values: Record<string, unknown>,
): string {
  const prepared = template
    .replace(/\{\{/g, ESCAPED_OPEN)
    .replace(/\}\}/g, ESCAPED_CLOSE);

  const replaced = prepared.replace(/\{([^{}]+)\}/g, (whole, rawToken: string) => {
    const key = rawToken.trim();
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      return stringifyValue(values[key]);
    }
    return whole;
  });

  return replaced.split(ESCAPED_OPEN).join("{").split(ESCAPED_CLOSE).join("}");
}
