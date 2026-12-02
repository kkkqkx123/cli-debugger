/**
 * Single-file HTML perf report
 *
 * Produces a self-contained HTML document with inline CSS and SVG. No
 * external scripts, fonts or stylesheets are referenced, so the report opens
 * offline and can be attached to incidents.
 */

import { redactValue } from "./report.js";
import { PERF_SCHEMA_VERSION } from "../schema.js";

/** Options for renderHtmlReport */
export interface HtmlReportOptions {
  title?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

interface SeriesPoint {
  t: number;
  cpuPercent?: number;
  rssBytes?: number;
  pssBytes?: number;
  threadCount?: number;
  gcPauseMs?: number;
  gcCount?: number;
  ioReadBytes?: number;
  ioWriteBytes?: number;
}

/** Timeline signal shown in the interactive report (single-file, offline) */
export interface TimelineSignalDef {
  field: keyof Omit<SeriesPoint, "t">;
  label: string;
  color: string;
  dashed: boolean;
}

/** All numeric timeline signals; order defines legend and grouped display */
export const TIMELINE_SIGNAL_DEFS: readonly TimelineSignalDef[] = [
  { field: "cpuPercent", label: "CPU %", color: "#2563eb", dashed: false },
  { field: "rssBytes", label: "RSS bytes", color: "#16a34a", dashed: true },
  { field: "pssBytes", label: "PSS bytes", color: "#0d9488", dashed: true },
  { field: "threadCount", label: "Threads", color: "#ca8a04", dashed: false },
  { field: "gcPauseMs", label: "GC pause ms", color: "#dc2626", dashed: false },
  { field: "gcCount", label: "GC count", color: "#9333ea", dashed: false },
  { field: "ioReadBytes", label: "IO read bytes", color: "#7c3aed", dashed: true },
  { field: "ioWriteBytes", label: "IO write bytes", color: "#db2777", dashed: true },
];

/** Availability of one signal across the cached timeline */
export interface TimelineSignalStatus {
  def: TimelineSignalDef;
  available: boolean;
  count: number;
  min: number | undefined;
  max: number | undefined;
  last: number | undefined;
}

function timelinePoints(report: Record<string, unknown>): SeriesPoint[] {
  return asArray(report["timeline"])
    .filter(isRecord)
    .map((entry) => ({
      t: typeof entry["t"] === "number" ? entry["t"] : 0,
      ...(typeof entry["cpuPercent"] === "number" ? { cpuPercent: entry["cpuPercent"] } : {}),
      ...(typeof entry["rssBytes"] === "number" ? { rssBytes: entry["rssBytes"] } : {}),
      ...(typeof entry["pssBytes"] === "number" ? { pssBytes: entry["pssBytes"] } : {}),
      ...(typeof entry["threadCount"] === "number" ? { threadCount: entry["threadCount"] } : {}),
      ...(typeof entry["gcPauseMs"] === "number" ? { gcPauseMs: entry["gcPauseMs"] } : {}),
      ...(typeof entry["gcCount"] === "number" ? { gcCount: entry["gcCount"] } : {}),
      ...(typeof entry["ioReadBytes"] === "number" ? { ioReadBytes: entry["ioReadBytes"] } : {}),
      ...(typeof entry["ioWriteBytes"] === "number" ? { ioWriteBytes: entry["ioWriteBytes"] } : {}),
    }));
}

/** Availability per signal; missing signals are reported unavailable, never zero-filled */
export function describeTimelineSignals(points: SeriesPoint[]): TimelineSignalStatus[] {
  return TIMELINE_SIGNAL_DEFS.map((def) => {
    let count = 0;
    let min: number | undefined;
    let max: number | undefined;
    let last: number | undefined;
    for (const point of points) {
      const value = point[def.field];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        continue;
      }
      count += 1;
      last = value;
      min = min === undefined ? value : Math.min(min, value);
      max = max === undefined ? value : Math.max(max, value);
    }
    return { def, available: count > 0, count, min, max, last };
  });
}

function downsampleForChart<T>(items: T[], limit: number): T[] {
  if (items.length <= limit || limit <= 0) {
    return items;
  }
  const kept: T[] = [];
  const step = (items.length - 1) / (limit - 1);
  for (let index = 0; index < limit; index += 1) {
    kept.push(items[Math.round(index * step) as number] as T);
  }
  return kept;
}

function seriesPath(points: SeriesPoint[], field: TimelineSignalDef["field"], toX: (t: number) => number, toY: (value: number, max: number) => number, max: number): string {
  return points
    .map((point, index) => {
      const value = point[field] ?? 0;
      return `${index === 0 ? "M" : "L"}${toX(point.t).toFixed(1)},${toY(value, max).toFixed(1)}`;
    })
    .join(" ");
}

function hoverDots(points: SeriesPoint[], field: TimelineSignalDef["field"], label: string, color: string, toX: (t: number) => number, toY: (value: number, max: number) => number, max: number): string {
  const sampled = downsampleForChart(points.filter((point) => typeof point[field] === "number"), 30);
  return sampled.map((point) => {
    const value = point[field] as number;
    const cx = toX(point.t).toFixed(1);
    const cy = toY(value, max).toFixed(1);
    return `<circle cx="${cx}" cy="${cy}" r="3" fill="${color}" opacity="0.85"><title>t=${escapeHtml(point.t)}ms ${escapeHtml(label)}=${escapeHtml(value)}</title></circle>`;
  }).join("");
}

function svgChart(points: SeriesPoint[]): string {
  if (points.length < 2) {
    return "";
  }
  const statuses = describeTimelineSignals(points);
  const available = statuses.filter((entry) => entry.available);
  if (available.length === 0) {
    return "";
  }
  const width = 720;
  const height = 180;
  const padding = 24;
  const drawn = downsampleForChart(points, 500);
  const maxX = Math.max(...drawn.map((point) => point.t), 1);
  const toX = (t: number): number => padding + (t / maxX) * (width - padding * 2);
  const toY = (value: number, max: number): number =>
    height - padding - (value / max) * (height - padding * 2);
  const groups = available.map((entry) => {
    const values = drawn.map((point) => (point[entry.def.field] as number | undefined) ?? 0);
    const max = Math.max(...values, 1);
    const path = seriesPath(drawn, entry.def.field, toX, toY, max);
    const dots = hoverDots(drawn, entry.def.field, entry.def.label, entry.def.color, toX, toY, max);
    const dash = entry.def.dashed ? ` stroke-dasharray="4 3"` : "";
    return `<g id="series-${escapeHtml(entry.def.field)}"><path d="${path}" fill="none" stroke="${entry.def.color}" stroke-width="2"${dash}><title>${escapeHtml(entry.def.label)} (max ${escapeHtml(max)})</title></path>${dots}</g>`;
  }).join("");
  return [
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="timeline">`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`,
    groups,
    `</svg>`,
  ].join("");
}

function svgSingleChart(points: SeriesPoint[], status: TimelineSignalStatus): string {
  if (points.length < 2 || !status.available) {
    return "";
  }
  const width = 720;
  const height = 90;
  const padding = 24;
  const drawn = downsampleForChart(points, 500);
  const maxX = Math.max(...drawn.map((point) => point.t), 1);
  const values = drawn.map((point) => (point[status.def.field] as number | undefined) ?? 0);
  const max = Math.max(...values, 1);
  const toX = (t: number): number => padding + (t / maxX) * (width - padding * 2);
  const toY = (value: number): number => height - padding - (value / max) * (height - padding * 2);
  const path = drawn.map((point, index) => `${index === 0 ? "M" : "L"}${toX(point.t).toFixed(1)},${toY((point[status.def.field] as number | undefined) ?? 0).toFixed(1)}`).join(" ");
  const dots = hoverDots(drawn, status.def.field, status.def.label, status.def.color, toX, (value) => toY(value), max);
  const dash = status.def.dashed ? ` stroke-dasharray="4 3"` : "";
  return [
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(status.def.label)}">`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`,
    `<g id="series-${escapeHtml(status.def.field)}-detail"><path d="${path}" fill="none" stroke="${status.def.color}" stroke-width="2"${dash}/>${dots}</g>`,
    `</svg>`,
  ].join("");
}

function timelineSection(points: SeriesPoint[]): string {
  if (points.length < 2) {
    return "";
  }
  const statuses = describeTimelineSignals(points);
  const legend = statuses.map((entry, index) => {
    if (!entry.available) {
      return `<span class="legend-item muted">${escapeHtml(entry.def.label)}: unavailable</span>`;
    }
    return `<button type="button" class="legend-item" data-toggle="series-${escapeHtml(entry.def.field)}" data-signal-index="${index}" aria-pressed="true" title="Toggle ${escapeHtml(entry.def.label)}"><span class="dot" style="background:${entry.def.color}"></span>${escapeHtml(entry.def.label)}</button>`;
  }).join("");
  const statsRows = statuses.map((entry) => `<tr><td>${escapeHtml(entry.def.label)}</td><td>${entry.available ? escapeHtml(entry.count) : "unavailable"}</td><td>${entry.min === undefined ? "unavailable" : escapeHtml(entry.min)}</td><td>${entry.max === undefined ? "unavailable" : escapeHtml(entry.max)}</td><td>${entry.last === undefined ? "unavailable" : escapeHtml(entry.last)}</td></tr>`).join("");
  const groups = statuses.map((entry) => {
    if (!entry.available) {
      return `<div class="signal-group"><h3>${escapeHtml(entry.def.label)}</h3><p class="muted">Signal unavailable in this report; not shown as zero.</p></div>`;
    }
    return `<div class="signal-group"><h3>${escapeHtml(entry.def.label)}</h3><div class="chart">${svgSingleChart(points, entry)}</div></div>`;
  }).join("");
  return [
    `<h2>Timeline</h2>`,
    `<div class="timeline-legend" role="group" aria-label="Timeline signals">${legend}</div>`,
    `<div class="chart">${svgChart(points)}</div>`,
    `<table><thead><tr><th>Signal</th><th>Points</th><th>Min</th><th>Max</th><th>Last</th></tr></thead><tbody>${statsRows}</tbody></table>`,
    groups,
    `<script>(function(){function toggle(id,btn){var g=document.getElementById(id);if(!g){return;}var hidden=g.getAttribute("display")==="none";if(hidden){g.removeAttribute("display");}else{g.setAttribute("display","none");}var detail=document.getElementById(id+"-detail");if(detail){if(hidden){detail.removeAttribute("display");}else{detail.setAttribute("display","none");}}btn.setAttribute("aria-pressed",hidden?"true":"false");if(btn.classList){btn.classList.toggle("off",!hidden);}}var items=document.querySelectorAll("[data-toggle]");for(var i=0;i<items.length;i++){(function(btn){btn.addEventListener("click",function(){var id=btn.getAttribute("data-toggle");if(id){toggle(id,btn);}});})(items[i]);}})();</script>`,
  ].join("");
}

function findingsTable(findings: unknown[]): string {
  if (findings.length === 0) {
    return "<p class=\"muted\">No findings.</p>";
  }
  const rows = findings
    .filter(isRecord)
    .map(
      (entry) =>
        `<tr><td>${escapeHtml(entry["severity"])}</td><td><code>${escapeHtml(entry["code"])}</code></td><td>${escapeHtml(entry["message"])}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>Severity</th><th>Code</th><th>Message</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function degradationsTable(degradations: unknown[]): string {
  if (degradations.length === 0) {
    return "<p class=\"muted\">No degradations.</p>";
  }
  const rows = degradations
    .filter(isRecord)
    .map(
      (entry) =>
        `<tr><td>${escapeHtml(entry["capability"])}</td><td>${escapeHtml(entry["reason"])}</td><td>${escapeHtml(entry["suggestion"] ?? "")}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>Capability</th><th>Reason</th><th>Suggestion</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** Render a perf report as a self-contained HTML document */
export function renderHtmlReport(
  report: unknown,
  options: HtmlReportOptions = {},
): string {
  const redacted = redactValue(report) as unknown;
  const record = isRecord(redacted) ? redacted : {};
  const target = isRecord(record["target"]) ? record["target"] : undefined;
  const verdict = isRecord(record["verdict"]) ? record["verdict"] : undefined;
  const findings = asArray(record["findings"]);
  const degradations = asArray(record["degradations"]);
  const points = timelinePoints(record);
  const title = options.title ?? "Performance Report";

  const summaryCards = [
    target === undefined
      ? ""
      : `<div class="card"><span class="label">Target</span><strong>PID ${escapeHtml(target["pid"] ?? "?")}</strong> ${escapeHtml(target["runtime"] ?? "unknown")}</div>`,
    verdict === undefined
      ? ""
      : `<div class="card"><span class="label">Verdict</span><strong>${escapeHtml(verdict["kind"])}</strong> confidence ${escapeHtml(verdict["confidence"] ?? "?")}</div>`,
    `<div class="card"><span class="label">Findings</span><strong>${findings.length}</strong></div>`,
    `<div class="card"><span class="label">Degradations</span><strong>${degradations.length}</strong></div>`,
  ].join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, sans-serif; background: #f8fafc; color: #0f172a; }
  main { max-width: 960px; margin: 0 auto; padding: 32px 20px 64px; }
  h1 { font-size: 24px; margin: 0 0 4px; }
  h2 { font-size: 18px; margin: 32px 0 12px; }
  .meta { color: #64748b; font-size: 13px; margin-bottom: 20px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
  .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px 14px; }
  .card .label { display: block; color: #64748b; font-size: 12px; margin-bottom: 4px; }
  table { width: 100%; border-collapse: collapse; background: #ffffff; border: 1px solid #e2e8f0; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e2e8f0; font-size: 13px; vertical-align: top; }
  th { background: #f1f5f9; font-weight: 600; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .muted { color: #64748b; font-size: 13px; }
  pre { background: #0f172a; color: #e2e8f0; padding: 16px; border-radius: 8px; overflow: auto; font-size: 12px; }
  .chart { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; margin: 12px 0; }
  .chart svg { width: 100%; height: auto; display: block; }
  .timeline-legend { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
  .legend-item { display: inline-flex; align-items: center; gap: 6px; border: 1px solid #e2e8f0; background: #ffffff; border-radius: 999px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
  .legend-item.off { opacity: 0.45; }
  span.legend-item { cursor: default; }
  .legend-item .dot { width: 10px; height: 10px; border-radius: 999px; display: inline-block; }
  .signal-group { margin: 16px 0; }
  .signal-group h3 { font-size: 14px; margin: 12px 0 6px; }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<div class="meta">schemaVersion ${PERF_SCHEMA_VERSION}</div>
<div class="cards">${summaryCards}</div>
${verdict !== undefined && typeof verdict["summary"] === "string" ? `<p>${escapeHtml(verdict["summary"])}</p>` : ""}
<h2>Findings</h2>
${findingsTable(findings)}
<h2>Degradations</h2>
${degradationsTable(degradations)}
${points.length > 1 ? timelineSection(points) : ""}
<h2>Appendix</h2>
<details><summary>Raw JSON</summary><pre>${escapeHtml(JSON.stringify(record, null, 2))}</pre></details>
</main>
</body>
</html>
`;
}
