/**
 * Single-file HTML perf report
 *
 * Produces a self-contained HTML document with inline CSS and SVG. No
 * external scripts, fonts or stylesheets are referenced, so the report opens
 * offline and can be attached to incidents.
 */

import { redactValue } from "./report.js";
import { PERF_SCHEMA_VERSION } from "./schema.js";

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
}

function timelinePoints(report: Record<string, unknown>): SeriesPoint[] {
  return asArray(report["timeline"])
    .filter(isRecord)
    .map((entry) => ({
      t: typeof entry["t"] === "number" ? entry["t"] : 0,
      ...(typeof entry["cpuPercent"] === "number" ? { cpuPercent: entry["cpuPercent"] } : {}),
      ...(typeof entry["rssBytes"] === "number" ? { rssBytes: entry["rssBytes"] } : {}),
    }));
}

function svgChart(points: SeriesPoint[]): string {
  if (points.length < 2) {
    return "";
  }
  const width = 720;
  const height = 160;
  const padding = 24;
  const maxX = Math.max(...points.map((point) => point.t), 1);
  const cpuValues = points.map((point) => point.cpuPercent ?? 0);
  const rssValues = points.map((point) => point.rssBytes ?? 0);
  const maxCpu = Math.max(...cpuValues, 1);
  const maxRss = Math.max(...rssValues, 1);
  const toX = (t: number): number => padding + (t / maxX) * (width - padding * 2);
  const toY = (value: number, max: number): number =>
    height - padding - (value / max) * (height - padding * 2);

  const cpuPath = points
    .map((point, index) => `${index === 0 ? "M" : "L"}${toX(point.t).toFixed(1)},${toY(point.cpuPercent ?? 0, maxCpu).toFixed(1)}`)
    .join(" ");
  const rssPath = points
    .map((point, index) => `${index === 0 ? "M" : "L"}${toX(point.t).toFixed(1)},${toY(point.rssBytes ?? 0, maxRss).toFixed(1)}`)
    .join(" ");

  return [
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="timeline">`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`,
    `<path d="${cpuPath}" fill="none" stroke="#2563eb" stroke-width="2"/>`,
    `<path d="${rssPath}" fill="none" stroke="#16a34a" stroke-width="2" stroke-dasharray="4 3"/>`,
    `<text x="${padding}" y="16" font-size="12" fill="#2563eb">CPU %</text>`,
    `<text x="${padding + 70}" y="16" font-size="12" fill="#16a34a">RSS bytes</text>`,
    `</svg>`,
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
  .chart { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; }
  .chart svg { width: 100%; height: auto; display: block; }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<div class="meta">schemaVersion ${PERF_SCHEMA_VERSION}</div>
<div class="cards">${summaryCards}</div>
${verdict !== undefined && typeof verdict["summary"] === "string" ? `<p>${escapeHtml(verdict["summary"])}</p>` : ""}
${points.length > 1 ? `<h2>Timeline</h2><div class="chart">${svgChart(points)}</div>` : ""}
<h2>Findings</h2>
${findingsTable(findings)}
<h2>Degradations</h2>
${degradationsTable(degradations)}
<h2>Appendix</h2>
<details><summary>Raw JSON</summary><pre>${escapeHtml(JSON.stringify(record, null, 2))}</pre></details>
</main>
</body>
</html>
`;
}
