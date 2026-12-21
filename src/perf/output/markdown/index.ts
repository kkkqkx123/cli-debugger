/**
 * Markdown rendering for perf results
 *
 * Conclusion-first documents for LLM consumption and agent manifests.
 */

import type { PerfCapability, PerfCapabilityGroup } from "../../catalog/index.js";
import { PERF_CAPABILITY_GROUPS } from "../../catalog/index.js";
import { redactValue } from "../report.js";
import { PERF_SCHEMA_VERSION } from "../../schema.js";
import type { Degradation, Finding } from "../../types/index.js";
import { isRecord, asArray, formatBytes, formatCell, formatNumber, table } from "./table.js";
import { NAMED_ARRAYS, renderDegradations, renderDoctorSections, renderFindings, renderNamedArray, renderNextActions, renderSummary, renderTarget } from "./sections.js";
import { RESULT_RENDER_SPECS, renderSection } from "./registry.js";

const TOP_N = 10;

/** Hint pointing to the interactive watch timeline (TTY only, pipes fall back to text) */
export const WATCH_TUI_HINT = "Tip: re-run with `dap perf watch --tui` for a live multi-signal timeline (TTY only; pipes fall back to text).";

/** Detail level for Markdown result rendering */
export type MarkdownVerbosity = "minimal" | "normal" | "verbose";

/** Options for Markdown result rendering */
export interface MarkdownRenderOptions {
  /** Maximum rows per top-N table (defaults to 10) */
  top?: number;
  /** Schema version shown in the HTML comment header */
  schemaVersion?: number;
  /** Detail level (defaults to normal, minimal keeps verdict plus problems) */
  verbosity?: MarkdownVerbosity;
  /** Emit a one-line confirmation when no problems exist (defaults to false) */
  successShortCircuit?: boolean;
  /** Message used by the empty-result short circuit */
  shortCircuitMessage?: string;
  /** Redact secrets in every section (defaults to true) */
  redact?: boolean;
}

export function renderResultMarkdown(
  kind: string,
  value: unknown,
  options: MarkdownRenderOptions = {},
): string {
  const top = options.top ?? TOP_N;
  const schemaVersion = options.schemaVersion ?? PERF_SCHEMA_VERSION;
  const verbosity = options.verbosity ?? "normal";
  const redacted = (options.redact === false ? value : redactValue(value)) as unknown;
  const lines: string[] = [`<!-- perf schemaVersion: ${schemaVersion} -->`, `# perf ${kind}`, ""];

  if (!isRecord(redacted)) {
    lines.push("```json", JSON.stringify(redacted, null, 2), "```");
    return `${lines.join("\n")}\n`;
  }

  if (options.successShortCircuit === true && isEmptyResult(redacted)) {
    lines.push(options.shortCircuitMessage ?? "no issues found", "");
    return `${lines.join("\n")}\n`;
  }

  lines.push(...renderTarget(redacted));
  if (lines[lines.length - 1] !== "") {
    lines.push("");
  }
  lines.push(...renderSummary(redacted));

  const findings = asArray(redacted["findings"]).filter(
    (entry): entry is Finding =>
      isRecord(entry) &&
      typeof entry["severity"] === "string" &&
      typeof entry["code"] === "string" &&
      typeof entry["message"] === "string",
  );
  lines.push(...renderFindings(findings));

  const degradations = asArray(redacted["degradations"]).filter(
    (entry): entry is Degradation =>
      isRecord(entry) &&
      typeof entry["capability"] === "string" &&
      typeof entry["reason"] === "string",
  );
  lines.push(...renderDegradations(degradations));

  if (verbosity !== "minimal") {
    lines.push(...renderDoctorSections(redacted));
    lines.push(...renderNextActions(redacted));

    const spec = RESULT_RENDER_SPECS[kind];
    const handledKeys = new Set<string>();
    if (spec !== undefined) {
      for (const section of spec.sections) {
        handledKeys.add(section.key);
        lines.push(...renderSection(section, asArray(redacted[section.key]), top));
      }
    }
    for (const general of NAMED_ARRAYS) {
      if (handledKeys.has(general.key)) {
        continue;
      }
      lines.push(...renderNamedArray(general, asArray(redacted[general.key]), top));
    }
  }

  // Generic scalar summary for results without findings/sections.
  if (verbosity !== "minimal" && findings.length === 0 && degradations.length === 0 && redacted["checks"] === undefined) {
    const scalarRows: string[][] = [];
    for (const [key, entry] of Object.entries(redacted)) {
      if (key === "target" || key === "findings" || key === "degradations") {
        continue;
      }
      if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
        scalarRows.push([key, formatCell(entry)]);
      }
    }
    if (scalarRows.length > 0) {
      lines.push("## Metrics", "", ...table(["key", "value"], scalarRows), "");
    }
  }

  if (isRecord(redacted) && (Array.isArray(redacted["points"]) || Array.isArray(redacted["timeline"]))) {
    lines.push(WATCH_TUI_HINT, "");
  }

  lines.push("## Appendix", "", "```json", JSON.stringify(redacted, null, 2), "```", "");
  return `${lines.join("\n")}\n`;
}

/** Whether a result carries no actionable problems */
function isEmptyResult(value: Record<string, unknown>): boolean {
  if (asArray(value["findings"]).length > 0) return false;
  if (asArray(value["degradations"]).length > 0) return false;
  if (asArray(value["checks"]).length > 0) return false;
  if (asArray(value["tools"]).length > 0) return false;
  for (const spec of NAMED_ARRAYS) {
    if (asArray(value[spec.key]).length > 0) return false;
  }
  return true;
}

/** Render the capability catalog as grouped Markdown tables */
export function renderCapabilityListMarkdown(
  capabilities: readonly PerfCapability[],
): string {
  const lines: string[] = [
    `<!-- perf schemaVersion: ${PERF_SCHEMA_VERSION} -->`,
    "# perf capabilities",
    "",
    "Use `dap perf run <capability>` with the shared target flags.",
    "",
  ];
  for (const group of PERF_CAPABILITY_GROUPS) {
    const entries = capabilities.filter((entry) => entry.group === group);
    if (entries.length === 0) {
      continue;
    }
    lines.push(`## ${group}`, "");
    const rows = entries.map((entry) => [
      entry.preferred === true ? `\`${entry.name}\` ★` : `\`${entry.name}\``,
      entry.supersededBy === undefined
        ? entry.preferred === true
          ? `${entry.description} (recommended first)`
          : entry.description
        : `${entry.description} (prefer \`${entry.supersededBy}\`)`,
      entry.runtimes === "all" ? "all" : entry.runtimes.join(", "),
      entry.destructive === true ? "yes" : "no",
      entry.implemented ? "yes" : "no",
    ]);
    lines.push(
      ...table(["capability", "description", "runtimes", "destructive", "run"], rows),
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Shape of the agent manifest emitted by `dap perf agent` */
export interface PerfAgentManifest {
  schemaVersion: number;
  generatedAt: string;
  usage: string[];
  exitCodes: Array<{ code: number; meaning: string }>;
  capabilities: PerfCapability[];
}

/** Build the agent manifest from the catalog */
export function buildAgentManifest(
  capabilities: readonly PerfCapability[],
  now: Date = new Date(),
): PerfAgentManifest {
  return {
    schemaVersion: PERF_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    usage: [
      "dap perf list --format json",
      "dap perf run <capability> --pid <pid> --format md",
      "dap perf doctor --pid <pid> --format json",
    ],
    exitCodes: [
      { code: 0, meaning: "success" },
      { code: 1, meaning: "general failure" },
      { code: 2, meaning: "invalid target or arguments" },
      { code: 3, meaning: "tool unavailable or unsupported platform" },
      { code: 4, meaning: "permission denied or confirmation required" },
      { code: 5, meaning: "gate violation" },
      { code: 6, meaning: "partial success with degradations" },
      { code: 130, meaning: "cancelled" },
    ],
    capabilities: [...capabilities],
  };
}

/** Render the agent manifest as Markdown */
export function renderAgentManifestMarkdown(manifest: PerfAgentManifest): string {
  const lines: string[] = [
    `<!-- perf schemaVersion: ${manifest.schemaVersion} -->`,
    "# perf agent manifest",
    "",
    `Generated: ${manifest.generatedAt}`,
    "",
    "## Usage",
    "",
    ...manifest.usage.map((entry) => `- \`${entry}\``),
    "",
    "## Exit codes",
    "",
    ...table(
      ["code", "meaning"],
      manifest.exitCodes.map((entry) => [String(entry.code), entry.meaning]),
    ),
    "",
  ];
  for (const group of PERF_CAPABILITY_GROUPS) {
    const entries = manifest.capabilities.filter((entry) => entry.group === group);
    if (entries.length === 0) {
      continue;
    }
    lines.push(`## ${group}`, "");
    for (const entry of entries) {
      lines.push(`### \`${entry.name}\``, "");
      lines.push(entry.description);
      lines.push("");
      lines.push(`- Runtimes: ${entry.runtimes === "all" ? "all" : entry.runtimes.join(", ")}`);
      if (entry.preferred === true) {
        lines.push("- Recommended: yes (generic entry, try this first)");
      }
      if (entry.supersededBy !== undefined) {
        lines.push(`- Prefer instead: \`${entry.supersededBy}\``);
      }
      lines.push(`- Destructive: ${entry.destructive === true ? "yes" : "no"}`);
      lines.push(`- Output: ${entry.outputKind}`);
      if (entry.options !== undefined) {
        for (const option of entry.options) {
          lines.push(
            `- Option: \`${option.flag}${option.value === undefined ? "" : ` ${option.value}`}\` - ${option.description}`,
          );
        }
      }
      lines.push(`- Example: \`${entry.example}\``);
      lines.push("");
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Group label lookup for CLI help */
export function groupLabel(group: PerfCapabilityGroup): string {
  return group;
}

/** One trend row for Markdown tables with missing-aware cells */
export interface TrendTableRow {
  runId: string;
  createdAt: string;
  runtime?: string;
  display: string;
  raw: number | undefined;
  status: "ok" | "missing" | "notApplicable";
}

/** Format a trend value with unit conversion (bytes human-readable) */
export function formatTrendValue(
  metric: string,
  value: number | undefined,
  status: "ok" | "missing" | "notApplicable" = value === undefined ? "missing" : "ok",
): string {
  if (status === "notApplicable" || value === undefined) {
    return "n/a";
  }
  if (metric === "rss" || metric === "heap") {
    return formatBytes(value);
  }
  if (metric === "cpu") {
    return `${value.toFixed(2)}%`;
  }
  if (metric === "gcPause") {
    return `${value.toFixed(1)} ms`;
  }
  return formatNumber(value);
}

/** Render a unified trend as Markdown without changing existing render paths */
export function renderTrendMarkdown(
  metric: string,
  rows: TrendTableRow[],
  summary: { direction: string; changeRate: number; missing: number },
): string {
  const lines = [
    `<!-- perf schemaVersion: ${PERF_SCHEMA_VERSION} -->`,
    `# perf trend ${metric}`,
    "",
    `- Direction: ${summary.direction} (${summary.changeRate.toFixed(2)}%)`,
    `- Missing points: ${summary.missing}`,
    "",
    "| run | created | runtime | value |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${row.runId} | ${row.createdAt} | ${row.runtime ?? "-"} | ${row.display} |`,
    ),
    "",
    WATCH_TUI_HINT,
    "",
  ];
  return `${lines.join("\n")}\n`;
}
