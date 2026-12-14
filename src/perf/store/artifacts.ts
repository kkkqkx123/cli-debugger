/**
 * Local perf artifact management
 *
 * Lists and cleans profiling artifacts written under a directory (heap
 * dumps, JFR recordings, perf.data, pprof, cpuprofile and speedscope files).
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { ExternalCommandRunner } from "../runners/runner.js";

/** Read a profiling artifact as UTF-8 text */
export async function readArtifactText(
  runner: ExternalCommandRunner | undefined,
  file: string,
): Promise<string> {
  if (runner?.readFile !== undefined) {
    return (await runner.readFile(file)).toString("utf8");
  }
  return fs.readFile(file, "utf8");
}

/** Read a profiling artifact as a binary buffer */
export async function readArtifactBuffer(
  runner: ExternalCommandRunner | undefined,
  file: string,
): Promise<Buffer> {
  if (runner?.readFile !== undefined) {
    return runner.readFile(file);
  }
  return fs.readFile(file);
}

/** Remove a profiling artifact, locally or on the target host */
export async function removeArtifact(
  runner: ExternalCommandRunner | undefined,
  file: string,
): Promise<void> {
  if (runner !== undefined) {
    if (runner.removeFile !== undefined) {
      await runner.removeFile(file).catch(() => undefined);
    }
    return;
  }
  await fs.rm(file, { force: true }).catch(() => undefined);
}

/** A local artifact file */
export interface ArtifactEntry {
  path: string;
  bytes: number;
  modifiedAt: string;
}

const ARTIFACT_PATTERNS = [
  ".hprof",
  ".jfr",
  ".perf.data",
  ".pprof",
  ".cpuprofile",
  ".speedscope.json",
  ".trace",
  ".svg",
  ".folded",
  ".tar.gz",
];

function looksLikeArtifact(file: string): boolean {
  const lower = file.toLowerCase();
  return ARTIFACT_PATTERNS.some((suffix) => lower.endsWith(suffix));
}

async function walk(directory: string, base: string, results: string[]): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walk(full, base, results);
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
}

/** List artifact files under a directory (recursive) */
export async function listArtifacts(directory: string): Promise<ArtifactEntry[]> {
  const files: string[] = [];
  await walk(path.resolve(directory), path.resolve(directory), files);
  const entries: ArtifactEntry[] = [];
  for (const file of files) {
    if (!looksLikeArtifact(file)) {
      continue;
    }
    try {
      const stat = await fs.stat(file);
      entries.push({
        path: file,
        bytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      });
    } catch {
      // File disappeared while scanning.
    }
  }
  entries.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt));
  return entries;
}

/** Remove artifact files older than a duration in milliseconds */
export async function cleanArtifacts(
  directory: string,
  olderThanMs: number,
  now: Date = new Date(),
): Promise<{ removed: number; freedBytes: number }> {
  const cutoff = now.getTime() - olderThanMs;
  const entries = await listArtifacts(directory);
  let removed = 0;
  let freedBytes = 0;
  for (const entry of entries) {
    if (Date.parse(entry.modifiedAt) >= cutoff) {
      continue;
    }
    try {
      await fs.rm(entry.path, { force: true });
      removed += 1;
      freedBytes += entry.bytes;
    } catch {
      // Best effort cleanup.
    }
  }
  return { removed, freedBytes };
}
