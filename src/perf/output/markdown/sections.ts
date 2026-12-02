/**
 * Markdown result sections
 *
 * Target, summary, findings and named-array rendering.
 */

import type { Degradation, Finding } from "../../types/index.js";
import { isRecord, asArray, formatBytes, formatCell, formatNumber, table, findNumber, findString } from "./table.js";

export function renderTarget(record: Record<string, unknown>): string[] {
  const target = record["target"];
  if (!isRecord(target)) {
    return [];
  }
  const pid = target["pid"] ?? "?";
  const runtime = target["runtime"] ?? "unknown";
  const name = typeof target["name"] === "string" ? ` (${target["name"]})` : "";
  return [`- Target: PID ${String(pid)} ${formatCell(runtime)}${name}`];
}

export function renderSummary(record: Record<string, unknown>): string[] {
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

export function renderFindings(findings: Finding[]): string[] {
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

export function renderDegradations(degradations: Degradation[]): string[] {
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

export interface NamedArraySpec {
  key: string;
  title: string;
  nameFields: string[];
  valueFields: string[];
  bytes?: boolean;
}

export const NAMED_ARRAYS: NamedArraySpec[] = [
  { key: "hotSpots", title: "CPU hot spots", nameFields: ["symbol", "name"], valueFields: ["percentage", "samples"] },
  { key: "growth", title: "Heap growth", nameFields: ["className", "name"], valueFields: ["bytesDelta", "instancesDelta", "growthRate"], bytes: true },
  { key: "added", title: "Added symbols", nameFields: ["symbol"], valueFields: ["currentPercent", "deltaPercent"] },
  { key: "removed", title: "Removed symbols", nameFields: ["symbol"], valueFields: ["baselinePercent", "deltaPercent"] },
  { key: "changed", title: "Changed symbols", nameFields: ["symbol"], valueFields: ["deltaPercent"] },
  { key: "entries", title: "Top entries", nameFields: ["symbol", "name", "className", "key"], valueFields: ["percentage", "value", "count", "bytes", "self"] },
  { key: "top", title: "Top entries", nameFields: ["symbol", "name", "className", "key"], valueFields: ["percentage", "value", "count", "bytes"] },
];

export function renderNamedArray(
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

export function renderDoctorSections(record: Record<string, unknown>): string[] {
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

export function renderNextActions(record: Record<string, unknown>): string[] {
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
