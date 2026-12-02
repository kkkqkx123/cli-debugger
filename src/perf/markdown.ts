/**
 * Markdown rendering for perf results
 *
 * Two audiences are supported:
 * - `renderResultMarkdown` renders any perf result as a compact,
 *   conclusion-first Markdown document for LLM consumption.
 * - `renderCapabilityListMarkdown` / `renderCapabilityManifestMarkdown`
 *   describe the capability catalog so AI agents can discover commands.
 *
 * Raw data is always preserved in a fenced JSON appendix; sections are never
 * silently truncated.
 */

import type { PerfCapability, PerfCapabilityGroup } from "./catalog.js";
import { PERF_CAPABILITY_GROUPS } from "./catalog.js";
import { redactValue } from "./report.js";
import { PERF_SCHEMA_VERSION } from "./schema.js";
import type { Degradation, Finding } from "./types.js";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  if (Number.isInteger(value)) {
    return value.toLocaleString("en-US");
  }
  return value.toFixed(2);
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return formatNumber(value);
  }
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size.toFixed(1)} ${units[index]}`;
}

function formatCell(value: unknown): string {
  if (value === undefined || value === null) {
    return "-";
  }
  if (typeof value === "number") {
    return formatNumber(value);
  }
  if (typeof value === "string") {
    return value.replace(/\|/g, "\\|").replace(/\n/g, " ");
  }
  if (typeof value === "boolean") {
    return value ? "yes" : "no";
  }
  return JSON.stringify(value).replace(/\|/g, "\\|");
}

function table(headers: string[], rows: string[][]): string[] {
  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
  ];
  for (const row of rows) {
    lines.push(`| ${row.join(" | ")} |`);
  }
  return lines;
}

function findNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function findString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value !== "") {
      return value;
    }
  }
  return undefined;
}

function renderTarget(record: Record<string, unknown>): string[] {
  const target = record["target"];
  if (!isRecord(target)) {
    return [];
  }
  const pid = target["pid"] ?? "?";
  const runtime = target["runtime"] ?? "unknown";
  const name = typeof target["name"] === "string" ? ` (${target["name"]})` : "";
  return [`- Target: PID ${String(pid)} ${formatCell(runtime)}${name}`];
}

function renderSummary(record: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const verdict = record["verdict"];
  if (isRecord(verdict)) {
    const kind = findString(verdict, ["kind"]) ?? "unknown";
    const confidence = findNumber(verdict, ["confidence"]);
    const summary = findString(verdict, ["summary"]);
    lines.push(`## Verdict`, "");
    lines.push(
      `**${kind}**${confidence === undefined ? "" : ` (confidence ${confidence.toFixed(2)})`}`,
    );
    if (summary !== undefined) {
      lines.push("", summary);
    }
    lines.push("");
  }

  const scenario = findString(record, ["scenario"]);
  const durationMs = findNumber(record, ["durationMs"]);
  const generatedAt = findString(record, ["generatedAt", "createdAt"]);
  const facts: string[] = [];
  if (scenario !== undefined) {
    facts.push(`- Scenario: ${scenario}`);
  }
  if (durationMs !== undefined) {
    facts.push(`- Duration: ${formatNumber(durationMs)} ms`);
  }
  if (generatedAt !== undefined) {
    facts.push(`- Generated: ${generatedAt}`);
  }
  if (facts.length > 0) {
    lines.push("## Summary", "", ...facts, "");
  }
  return lines;
}

function renderFindings(findings: Finding[]): string[] {
  if (findings.length === 0) {
    return [];
  }
  const rows = findings.map((finding) => [
    formatCell(finding.severity),
    formatCell(finding.code),
    formatCell(finding.message),
  ]);
  return ["## Findings", "", ...table(["severity", "code", "message"], rows), ""];
}

function renderDegradations(degradations: Degradation[]): string[] {
  if (degradations.length === 0) {
    return [];
  }
  const rows = degradations.map((entry) => [
    formatCell(entry.capability),
    formatCell(entry.reason),
    formatCell(entry.suggestion),
  ]);
  return ["## Degradations", "", ...table(["capability", "reason", "suggestion"], rows), ""];
}

interface NamedArraySpec {
  key: string;
  title: string;
  nameFields: string[];
  valueFields: string[];
  bytes?: boolean;
}

const NAMED_ARRAYS: NamedArraySpec[] = [
  { key: "hotSpots", title: "CPU hot spots", nameFields: ["symbol", "name"], valueFields: ["percentage", "samples"] },
  { key: "growth", title: "Heap growth", nameFields: ["className", "name"], valueFields: ["bytesDelta", "instancesDelta", "growthRate"], bytes: true },
  { key: "added", title: "Added symbols", nameFields: ["symbol"], valueFields: ["currentPercent", "deltaPercent"] },
  { key: "removed", title: "Removed symbols", nameFields: ["symbol"], valueFields: ["baselinePercent", "deltaPercent"] },
  { key: "changed", title: "Changed symbols", nameFields: ["symbol"], valueFields: ["deltaPercent"] },
  { key: "entries", title: "Top entries", nameFields: ["symbol", "name", "className", "key"], valueFields: ["percentage", "value", "count", "bytes", "self"] },
  { key: "top", title: "Top entries", nameFields: ["symbol", "name", "className", "key"], valueFields: ["percentage", "value", "count", "bytes"] },
];

function renderNamedArray(
  spec: NamedArraySpec,
  value: unknown[],
  top: number,
): string[] {
  if (value.length === 0) {
    return [];
  }
  const rows: string[][] = [];
  for (const entry of value.slice(0, top)) {
    if (!isRecord(entry)) {
      continue;
    }
    const name =
      findString(entry, spec.nameFields) ??
      findString(entry, ["code", "id"]) ??
      JSON.stringify(entry).slice(0, 40);
    let metric: unknown = undefined;
    for (const field of spec.valueFields) {
      if (entry[field] !== undefined) {
        metric = entry[field];
        break;
      }
    }
    const rendered =
      spec.bytes === true && typeof metric === "number"
        ? formatBytes(metric)
        : formatCell(metric);
    rows.push([formatCell(name), rendered]);
  }
  if (rows.length === 0) {
    return [];
  }
  const lines = [`## ${spec.title} (top ${Math.min(top, value.length)})`, ""];
  lines.push(...table(["name", "value"], rows));
  if (value.length > top) {
    lines.push("", `… ${value.length - top} more (see appendix)`);
  }
  lines.push("");
  return lines;
}

function renderDoctorSections(record: Record<string, unknown>): string[] {
  const checks = asArray(record["checks"]);
  const tools = asArray(record["tools"]);
  if (checks.length === 0 && tools.length === 0) {
    return [];
  }
  const lines: string[] = [];
  if (checks.length > 0) {
    const rows = checks
      .filter(isRecord)
      .map((entry) => [
        formatCell(entry["status"]),
        formatCell(entry["name"]),
        formatCell(entry["detail"]),
        formatCell(entry["fix"]),
      ]);
    lines.push("## Checks", "", ...table(["status", "check", "detail", "fix"], rows), "");
  }
  if (tools.length > 0) {
    const rows = tools
      .filter(isRecord)
      .map((entry) => [
        formatCell(entry["name"]),
        formatCell(entry["available"]),
        formatCell(entry["path"] ?? entry["reason"]),
      ]);
    lines.push("## Tools", "", ...table(["tool", "available", "detail"], rows), "");
  }
  return lines;
}

function renderNextActions(record: Record<string, unknown>): string[] {
  const actions = asArray(record["nextActions"]);
  if (actions.length === 0) {
    return [];
  }
  const lines = ["## Next actions", ""];
  for (const action of actions) {
    if (isRecord(action)) {
      const reason = findString(action, ["reason"]) ?? "next step";
      const command = findString(action, ["command"]) ?? "";
      lines.push(`- ${reason}: \`${command}\``);
    } else if (typeof action === "string") {
      lines.push(`- \`${action}\``);
    }
  }
  lines.push("");
  return lines;
}

/** Render any perf result as a compact, conclusion-first Markdown document */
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
