/**
 * Shared parsing for breakpoint and run-to locations.
 *
 * Accepts `file:line`, `file:line:condition` and Windows paths such as
 * `C:\src\a.java:12`. The first purely numeric segment is treated as the line
 * number, which keeps drive letters out of the line field.
 */

/** Parsed breakpoint location */
export interface ParsedLocation {
  /** `file:line` portion used as the breakpoint location */
  fileLine: string;
  /** Parsed line number, when the input contains one */
  line?: number;
  /** Inline condition (the part after the line number) */
  condition?: string;
}

/**
 * Parse a location string into file, line and inline condition.
 *
 * Inputs without a numeric segment (for example `exception`) are returned
 * unchanged so protocol-specific breakpoint kinds keep working.
 */
export function parseLocation(input: string): ParsedLocation {
  const parts = input.split(":");
  const lineIndex = parts.findIndex((part) => /^\d+$/.test(part));
  if (lineIndex < 0) {
    return { fileLine: input };
  }

  const file = parts.slice(0, lineIndex).join(":");
  const line = Number.parseInt(parts[lineIndex] ?? "", 10);
  const condition = parts.slice(lineIndex + 1).join(":");

  return {
    fileLine: file === "" ? input : `${file}:${line}`,
    line,
    ...(condition === "" ? {} : { condition }),
  };
}