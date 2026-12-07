/**
 * PerfReporter — markdown / JSON report rendering
 *
 * Renders any checkup or composition result with redaction, overhead
 * disclosure and degradation sections. Reports are plain data plus
 * metadata; .hprof / .jfr artifacts are referenced by path, never inlined.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { PerfConfig } from "../../types/config.js";

/** Options for PerfReporter */
export interface PerfReporterOptions {
  config?: Partial<PerfConfig>;
}

/** Options for report rendering */
export interface ReportRenderOptions {
  redact?: boolean;
}

/** Options for report saving */
export interface ReportSaveOptions {
  name: string;
  format: "json" | "markdown";
  redact?: boolean;
}

/** Report rendering with redaction and degradation disclosure */
export class PerfReporter {
  private readonly config: Partial<PerfConfig>;

  constructor(options: PerfReporterOptions = {}) {
    this.config = options.config ?? {};
  }

  private shouldRedact(explicit?: boolean): boolean {
    if (explicit !== undefined) {
      return explicit;
    }
    return this.config.redact ?? true;
  }

  /** Render a report object to markdown text */
  toMarkdown(report: object, options: ReportRenderOptions = {}): string {
    const redacted = this.shouldRedact(options.redact)
      ? (redactValue(report) as Record<string, unknown>)
      : (report as Record<string, unknown>);
    return renderMarkdown(redacted);
  }

  /** Render a report object to JSON text */
  toJson(report: object, options: ReportRenderOptions = {}): string {
    const redacted = this.shouldRedact(options.redact)
      ? redactValue(report)
      : report;
    return JSON.stringify(redacted, null, 2);
  }

  /** Save folded stacks (flame-graph input) for inferno / speedscope / pprof */
  async saveFolded(
    profile: { foldedStacks: string[] },
    name: string,
  ): Promise<{ file: string; bytes: number }> {
    const outputDir = this.config.outputDir ?? ".";
    await fs.mkdir(outputDir, { recursive: true });
    const file = path.isAbsolute(name) ? name : path.join(outputDir, name);
    const content = `${profile.foldedStacks.join("\n")}\n`;
    await fs.writeFile(file, content, "utf8");
    const stat = await fs.stat(file);
    return { file, bytes: stat.size };
  }

  /** Save a report to outputDir and return path plus byte size */
  async save(
    report: object,
    options: ReportSaveOptions,
  ): Promise<{ file: string; bytes: number }> {
    const outputDir = this.config.outputDir ?? ".";
    await fs.mkdir(outputDir, { recursive: true });
    const file = path.isAbsolute(options.name)
      ? options.name
      : path.join(outputDir, options.name);
    const content =
      options.format === "markdown"
        ? this.toMarkdown(report, { redact: options.redact })
        : this.toJson(report, { redact: options.redact });
    await fs.writeFile(file, content, "utf8");
    const stat = await fs.stat(file);
    return { file, bytes: stat.size };
  }
}

/** Redact home directories, users, passwords and credential query strings */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map(redactValue);
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (/password|passwd|secret|token|credential|api[_-]?key|private[_-]?key|bearer|authorization/i.test(key)) {
        out[key] = "[redacted]";
      } else {
        out[key] = redactValue(entry);
      }
    }
    return out;
  }
  return value;
}

function redactString(value: string): string {
  let result = value;
  const home = process.env["HOME"] ?? process.env["USERPROFILE"];
  if (home !== undefined && home !== "") {
    result = result.split(home).join("~");
  }
  result = result.replace(/(jdbc:[^?\s]*\?[^#\s]*?password=)[^&\s]+/gi, "$1[redacted]");
  result = result.replace(/([?&](?:password|passwd|secret|token|credential|api[_-]?key|auth[_-]?token)=)[^&\s]+/gi, "$1[redacted]");
  result = result.replace(/((?:password|passwd|secret|token|credential|api[_-]?key|private[_-]?key|bearer|authorization)["']?\s*[:=]\s*["']?)([^"',\s}]+)/gi, "$1[redacted]");
  return result;
}

function renderMarkdown(report: Record<string, unknown>): string {
  const lines: string[] = ["# Performance Report", ""];
  lines.push(`- Generated: ${new Date().toISOString()}`);
  const target = report["target"] as Record<string, unknown> | undefined;
  if (target !== undefined) {
    lines.push(`- Target: PID ${String(target["pid"] ?? "?")} (${String(target["runtime"] ?? "unknown")})`);
  }
  lines.push("");
  const sections = report["sections"] as Record<string, unknown> | undefined;
  if (sections !== undefined) {
    for (const [name, section] of Object.entries(sections)) {
      lines.push(`## ${name}`, "");
      lines.push("```json");
      lines.push(JSON.stringify(section, null, 2));
      lines.push("```", "");
    }
  }
  const findings = report["findings"] as
    | Array<{ severity: string; code: string; message: string }>
    | undefined;
  if (findings !== undefined && findings.length > 0) {
    lines.push("## Findings", "");
    for (const finding of findings) {
      lines.push(`- [${finding.severity}] ${finding.code}: ${finding.message}`);
    }
    lines.push("");
  }
  const degradations = report["degradations"] as
    | Array<{ capability: string; reason: string; suggestion?: string }>
    | undefined;
  if (degradations !== undefined && degradations.length > 0) {
    lines.push("## Degradations", "");
    for (const entry of degradations) {
      lines.push(
        `- ${entry.capability}: ${entry.reason}${entry.suggestion === undefined ? "" : ` (${entry.suggestion})`}`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}
