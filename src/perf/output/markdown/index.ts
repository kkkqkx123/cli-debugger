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

const TOP_N = 10;

/** Hint pointing to the interactive watch timeline (TTY only, pipes fall back to text) */
export const WATCH_TUI_HINT = "Tip: re-run with `dap perf watch --tui` for a live multi-signal timeline (TTY only; pipes fall back to text).";

/** Options for Markdown result rendering */
export interface MarkdownRenderOptions {
  /** Maximum rows per top-N table (defaults to 10) */
  top?: number;
  /** Schema version shown in the HTML comment header */
  schemaVersion?: number;
}

export function renderResultMarkdown(
  kind: string,
  value: unknown,
  options: MarkdownRenderOptions = {},
): string {
  const top = options.top ?? TOP_N;
  const schemaVersion = options.schemaVersion ?? PERF_SCHEMA_VERSION;
  const lines: string[] = [`<!-- perf schemaVersion: ${schemaVersion} -->`, `# perf ${kind}`, ""];

  if (!isRecord(value)) {
    lines.push("```json", JSON.stringify(value, null, 2), "```");
    return `${lines.join("\n")}\n`;
  }

  lines.push(...renderTarget(value));
  if (lines[lines.length - 1] !== "") {
    lines.push("");
  }
  lines.push(...renderSummary(value));

  const findings = asArray(value["findings"]).filter(
    (entry): entry is Finding =>
      isRecord(entry) &&
      typeof entry["severity"] === "string" &&
      typeof entry["code"] === "string" &&
      typeof entry["message"] === "string",
  );
  lines.push(...renderFindings(findings));

  const degradations = asArray(value["degradations"]).filter(
    (entry): entry is Degradation =>
      isRecord(entry) &&
      typeof entry["capability"] === "string" &&
      typeof entry["reason"] === "string",
  );
  lines.push(...renderDegradations(degradations));

  lines.push(...renderDoctorSections(value));
  lines.push(...renderNextActions(value));

  for (const spec of NAMED_ARRAYS) {
    lines.push(...renderNamedArray(spec, asArray(value[spec.key]), top));
  }

  // Generic scalar summary for results without findings/sections.
  if (findings.length === 0 && degradations.length === 0 && value["checks"] === undefined) {
    const scalarRows: string[][] = [];
    for (const [key, entry] of Object.entries(value)) {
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

  if (isRecord(value) && (Array.isArray(value["points"]) || Array.isArray(value["timeline"]))) {
    lines.push(WATCH_TUI_HINT, "");
  }

  const redacted = redactValue(value);
  lines.push("## Appendix", "", "```json", JSON.stringify(redacted, null, 2), "```", "");
  return `${lines.join("\n")}\n`;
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
      entry.implemented ? "yes" : `legacy: ${entry.legacy ?? "-"}`,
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
      if (entry.legacy !== undefined) {
        lines.push(`- Legacy command: \`dap perf ${entry.legacy}\``);
      }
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
