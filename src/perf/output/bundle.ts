/**
 * Incident bundle export
 *
 * Writes a shareable bundle with a README, metadata, report JSON/HTML,
 * optional timeline and artifacts, plus a hashed manifest. Credentials and
 * home paths are redacted before writing.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { RunRecord, RunStore } from "../store/index.js";
import { redactValue } from "./report.js";
import { renderHtmlReport } from "./html.js";

/** Options for createBundle */
export interface BundleOptions {
  outPath: string;
  includeArtifacts?: boolean;
  redact?: boolean;
}

/** Result of bundle creation */
export interface BundleResult {
  directory: string;
  archive?: string;
  files: string[];
}

interface ManifestEntry {
  path: string;
  bytes: number;
  sha256: string;
}

async function listFiles(directory: string, base = directory): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(full, base)));
    } else if (entry.isFile()) {
      files.push(path.relative(base, full));
    }
  }
  return files;
}

async function hashFile(file: string): Promise<{ bytes: number; sha256: string }> {
  const content = await fs.readFile(file);
  return {
    bytes: content.byteLength,
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}

function readmeFor(record: RunRecord, report: unknown): string {
  const lines = [
    `# Perf incident bundle ${record.id}`,
    "",
    `- Created: ${record.createdAt}`,
    `- Target: PID ${record.target.pid} (${record.target.runtime})`,
    `- Scenario: ${record.scenario}`,
  ];
  if (record.verdict !== undefined) {
    lines.push(`- Verdict: ${record.verdict.kind} (confidence ${record.verdict.confidence})`);
    lines.push("", record.verdict.summary);
  }
  if (typeof report === "object" && report !== null) {
    const actions = (report as { nextActions?: unknown }).nextActions;
    if (Array.isArray(actions) && actions.length > 0) {
      lines.push("", "## Next actions", "");
      for (const action of actions) {
        if (typeof action === "object" && action !== null) {
          const entry = action as { reason?: string; command?: string };
          lines.push(`- ${entry.reason ?? "next step"}: \`${entry.command ?? ""}\``);
        }
      }
    }
  }
  lines.push("", "## Files", "", "- meta.json", "- report.json", "- report.html", "- timeline.jsonl (when available)", "");
  return lines.join("\n");
}

async function runTar(outPath: string, directory: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("tar", ["-czf", outPath, "-C", path.dirname(directory), path.basename(directory)], {
      stdio: "ignore",
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

/** Create an incident bundle for a stored run */
export async function createBundle(
  store: RunStore,
  runId: string,
  options: BundleOptions,
): Promise<BundleResult> {
  const { record, report } = await store.show(runId);
  const redact = options.redact ?? true;
  const archiveRequested = options.outPath.endsWith(".tar.gz") || options.outPath.endsWith(".tgz");
  const directory = archiveRequested
    ? path.join(await fs.mkdtemp(path.join(os.tmpdir(), "perf-bundle-")), `incident-${runId}`)
    : path.resolve(options.outPath);

  await fs.mkdir(directory, { recursive: true });
  const safeRecord = redact ? (redactValue(record) as RunRecord) : record;
  const safeReport = redact ? redactValue(report) : report;

  await fs.writeFile(path.join(directory, "README.md"), readmeFor(safeRecord, safeReport), "utf8");
  await fs.writeFile(path.join(directory, "meta.json"), `${JSON.stringify(safeRecord, null, 2)}\n`, "utf8");
  await fs.writeFile(path.join(directory, "report.json"), `${JSON.stringify(safeReport, null, 2)}\n`, "utf8");
  await fs.writeFile(path.join(directory, "report.html"), renderHtmlReport(safeReport), "utf8");

  const timeline = typeof safeReport === "object" && safeReport !== null
    ? (safeReport as { timeline?: unknown }).timeline
    : undefined;
  if (Array.isArray(timeline)) {
    const lines = timeline.map((point) => JSON.stringify(point)).join("\n");
    await fs.writeFile(path.join(directory, "timeline.jsonl"), `${lines}\n`, "utf8");
  }

  if (options.includeArtifacts === true) {
    const artifactsDir = path.join(directory, "artifacts");
    await fs.mkdir(artifactsDir, { recursive: true });
    for (const artifact of record.artifacts) {
      try {
        await fs.copyFile(artifact.path, path.join(artifactsDir, path.basename(artifact.path)));
      } catch {
        // Artifact may live on a remote host; skip it.
      }
    }
  }

  const files = await listFiles(directory);
  const manifest: ManifestEntry[] = [];
  for (const file of files) {
    if (file === "manifest.json") {
      continue;
    }
    const hashed = await hashFile(path.join(directory, file));
    manifest.push({ path: file, ...hashed });
  }
  await fs.writeFile(
    path.join(directory, "manifest.json"),
    `${JSON.stringify({ runId, createdAt: record.createdAt, files: manifest }, null, 2)}\n`,
    "utf8",
  );

  let archive: string | undefined;
  if (archiveRequested) {
    const tarPath = path.resolve(options.outPath);
    if (await runTar(tarPath, directory)) {
      archive = tarPath;
    }
  }

  return {
    directory,
    ...(archive === undefined ? {} : { archive }),
    files: [...files, "manifest.json"],
  };
}
