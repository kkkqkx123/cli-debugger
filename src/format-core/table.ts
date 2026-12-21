/**
 * Shared table primitives
 *
 * Aligned plain-text grids for the CLI/SDK writers and GitHub-flavored
 * Markdown tables for perf reports, built from one place so column width,
 * padding and separator rules stay identical across surfaces.
 */

/** Aligned plain-text grid parts (no ANSI styling) */
export interface GridTable {
  headerLine: string;
  separator: string;
  bodyLines: string[];
}

/** Build an aligned plain-text grid from headers and already-filtered rows */
export function buildGridTable(headers: string[], rows: string[][]): GridTable {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)),
  );
  const headerLine = headers
    .map((h, i) => h.padEnd(widths[i] ?? 0))
    .join(" | ");
  const separator = widths.map((w) => "-".repeat(w ?? 0)).join("-+-");
  const bodyLines = rows.map((row) =>
    row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(" | "),
  );
  return { headerLine, separator, bodyLines };
}

/** Build a GitHub-flavored Markdown table (cell escaping is the caller's job) */
export function renderMarkdownTable(
  headers: string[],
  rows: string[][],
): string[] {
  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
  ];
  for (const row of rows) {
    lines.push(`| ${row.join(" | ")} |`);
  }
  return lines;
}
