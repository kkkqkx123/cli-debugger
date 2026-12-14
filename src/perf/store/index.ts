/**
 * Perf run store
 *
 * Persists each analysis as a run directory under `<storageDir>/runs/<id>`:
 * meta.json, report.json and an index.json entry. When the storage directory
 * is not writable the store degrades to an in-memory map so sampling is never
 * blocked by persistence.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { PerfArtifact, PerfTarget } from "../types/index.js";
import type { UnifiedMetricSnapshot } from "../gate/index.js";
import { extractUnifiedMetrics } from "../gate/index.js";
import { createRunId, PERF_SCHEMA_VERSION } from "../schema.js";

/** Verdict summary persisted with a run */
export interface RunVerdict {
  kind: string;
  confidence: number;
  summary: string;
}

/** A stored perf run */
export interface RunRecord {
  id: string;
  createdAt: string;
  target: PerfTarget;
  scenario: string;
  tags: string[];
  verdict?: RunVerdict;
  reportPath: string;
  artifacts: PerfArtifact[];
  toolVersions: Record<string, string>;
  schemaVersion: number;
  metrics?: UnifiedMetricSnapshot;
}

/** Lightweight index entry */
export interface RunIndexEntry {
  id: string;
  createdAt: string;
  pid: number;
  runtime: PerfTarget["runtime"];
  scenario: string;
  tags: string[];
  verdictKind?: string;
  metrics?: UnifiedMetricSnapshot;
}

/** Input for saving a run */
export interface SaveRunInput {
  report: unknown;
  target: PerfTarget;
  scenario: string;
  tags?: string[];
  verdict?: RunVerdict;
  artifacts?: PerfArtifact[];
  toolVersions?: Record<string, string>;
}

/** Options for RunStore */
export interface RunStoreOptions {
  rootDir?: string;
  now?: () => Date;
}

/** Storage for runs with in-memory fallback */
export class RunStore {
  readonly rootDir: string;
  private readonly now: () => Date;
  private readonly memory = new Map<string, { record: RunRecord; report: unknown }>();

  constructor(options: RunStoreOptions = {}) {
    this.rootDir = path.resolve(options.rootDir ?? ".dap/perf");
    this.now = options.now ?? (() => new Date());
  }

  private get runsDir(): string {
    return path.join(this.rootDir, "runs");
  }

  private get indexPath(): string {
    return path.join(this.rootDir, "index.json");
  }

  private async readIndex(): Promise<RunIndexEntry[]> {
    try {
      const content = await fs.readFile(this.indexPath, "utf8");
      const parsed = JSON.parse(content) as unknown;
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed.filter(
        (entry): entry is RunIndexEntry =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as RunIndexEntry).id === "string" &&
          typeof (entry as RunIndexEntry).createdAt === "string",
      );
    } catch {
      return [];
    }
  }

  /** Save a run report and its metadata; falls back to memory on write errors */
  async save(input: SaveRunInput): Promise<RunRecord> {
    const createdAt = this.now();
    const id = createRunId(createdAt);
    let snapshot: UnifiedMetricSnapshot | undefined;
    try {
      snapshot = extractUnifiedMetrics(input.report, { fallback: true });
    } catch {
      snapshot = undefined;
    }
    const record: RunRecord = {
      id,
      createdAt: createdAt.toISOString(),
      target: input.target,
      scenario: input.scenario,
      tags: input.tags ?? [],
      reportPath: "",
      artifacts: input.artifacts ?? [],
      toolVersions: input.toolVersions ?? {},
      schemaVersion: PERF_SCHEMA_VERSION,
      ...(input.verdict === undefined ? {} : { verdict: input.verdict }),
      ...(snapshot === undefined ? {} : { metrics: snapshot }),
    };
    const runDir = path.join(this.runsDir, id);
    try {
      await fs.mkdir(runDir, { recursive: true });
      const reportPath = path.join(runDir, "report.json");
      await fs.writeFile(reportPath, `${JSON.stringify(input.report, null, 2)}\n`, "utf8");
      record.reportPath = reportPath;
      await fs.writeFile(
        path.join(runDir, "meta.json"),
        `${JSON.stringify(record, null, 2)}\n`,
        "utf8",
      );
      const index = await this.readIndex();
      index.push({
        id,
        createdAt: record.createdAt,
        pid: record.target.pid,
        runtime: record.target.runtime,
        scenario: record.scenario,
        tags: record.tags,
        ...(record.verdict === undefined ? {} : { verdictKind: record.verdict.kind }),
        ...(record.metrics === undefined ? {} : { metrics: record.metrics }),
      });
      await fs.mkdir(this.rootDir, { recursive: true });
      await fs.writeFile(this.indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
      return record;
    } catch {
      this.memory.set(id, { record, report: input.report });
      return record;
    }
  }

  /** List stored runs, newest first */
  async list(filter: { pid?: number; last?: number } = {}): Promise<RunRecord[]> {
    const records: RunRecord[] = [];
    const index = await this.readIndex();
    for (const entry of index) {
      if (filter.pid !== undefined && entry.pid !== filter.pid) {
        continue;
      }
      const record = await this.readMeta(entry.id);
      if (record !== undefined) {
        records.push(record);
      }
    }
    for (const { record } of this.memory.values()) {
      if (filter.pid !== undefined && record.target.pid !== filter.pid) {
        continue;
      }
      if (!records.some((entry) => entry.id === record.id)) {
        records.push(record);
      }
    }
    records.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    return filter.last === undefined ? records : records.slice(0, filter.last);
  }

  private async readMeta(id: string): Promise<RunRecord | undefined> {
    const inMemory = this.memory.get(id);
    if (inMemory !== undefined) {
      return inMemory.record;
    }
    try {
      const content = await fs.readFile(path.join(this.runsDir, id, "meta.json"), "utf8");
      return JSON.parse(content) as RunRecord;
    } catch {
      return undefined;
    }
  }

  /** Load a run record and its report */
  async show(id: string): Promise<{ record: RunRecord; report: unknown }> {
    const inMemory = this.memory.get(id);
    if (inMemory !== undefined) {
      return inMemory;
    }
    const record = await this.readMeta(id);
    if (record === undefined) {
      throw new Error(`Run '${id}' was not found`);
    }
    let report: unknown = undefined;
    if (record.reportPath !== "") {
      try {
        report = JSON.parse(await fs.readFile(record.reportPath, "utf8")) as unknown;
      } catch {
        report = undefined;
      }
    }
    return { record, report };
  }

  /** Load only the report for a run */
  async getReport(id: string): Promise<unknown> {
    return (await this.show(id)).report;
  }

  /** Unified metrics for a run, preferring the stored snapshot */
  async metricsFor(id: string): Promise<UnifiedMetricSnapshot> {
    const { record, report } = await this.show(id);
    if (record.metrics !== undefined) {
      return record.metrics;
    }
    const index = await this.readIndex();
    const entry = index.find((item) => item.id === id);
    if (entry?.metrics !== undefined) {
      return entry.metrics;
    }
    return extractUnifiedMetrics(report, { fallback: true });
  }

  /** Raw index entries including snapshots, without opening reports */
  async indexEntries(): Promise<RunIndexEntry[]> {
    const index = await this.readIndex();
    for (const { record } of this.memory.values()) {
      if (!index.some((entry) => entry.id === record.id)) {
        index.push({
          id: record.id,
          createdAt: record.createdAt,
          pid: record.target.pid,
          runtime: record.target.runtime,
          scenario: record.scenario,
          tags: record.tags,
          ...(record.verdict === undefined ? {} : { verdictKind: record.verdict.kind }),
          ...(record.metrics === undefined ? {} : { metrics: record.metrics }),
        });
      }
    }
    return index;
  }

  /** Resolve `latest`, `latest~N` or an explicit run id */
  async resolveRef(ref: string): Promise<string> {
    if (ref === "latest" || /^latest~\d+$/.test(ref)) {
      const runs = await this.list();
      const offset = ref === "latest" ? 0 : Number.parseInt(ref.slice("latest~".length), 10);
      const entry = runs[offset];
      if (entry === undefined) {
        throw new Error(`No run found for '${ref}'`);
      }
      return entry.id;
    }
    const record = await this.readMeta(ref);
    if (record === undefined) {
      throw new Error(`Run '${ref}' was not found`);
    }
    return ref;
  }

  /** Remove a single run */
  async remove(id: string): Promise<boolean> {
    const hadMemory = this.memory.delete(id);
    let hadDisk = false;
    try {
      await fs.rm(path.join(this.runsDir, id), { recursive: true, force: true });
      hadDisk = true;
      const index = (await this.readIndex()).filter((entry) => entry.id !== id);
      await fs.writeFile(this.indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
    } catch {
      // Keep going; memory removal still applies
    }
    return hadMemory || hadDisk;
  }

  /** Remove runs older than a duration in milliseconds */
  async removeOlderThan(ageMs: number): Promise<number> {
    const cutoff = this.now().getTime() - ageMs;
    const index = (await this.readIndex()).filter((entry) => Date.parse(entry.createdAt) >= cutoff);
    const indexIds = new Set(index.map((entry) => entry.id));
    const all = await this.readIndex();
    let removed = 0;
    for (const entry of all) {
      if (!indexIds.has(entry.id)) {
        await this.remove(entry.id);
        removed += 1;
      }
    }
    for (const id of [...this.memory.keys()]) {
      const record = this.memory.get(id)?.record;
      if (record !== undefined && Date.parse(record.createdAt) < cutoff) {
        this.memory.delete(id);
        removed += 1;
      }
    }
    return removed;
  }
}

/** Read unified metrics for a run reference or a JSON file path */
export async function readUnifiedMetrics(
  store: RunStore,
  ref: string,
): Promise<{ snapshot: UnifiedMetricSnapshot; runtime?: string }> {
  try {
    const stat = await fs.stat(ref);
    if (stat.isFile()) {
      const report = JSON.parse(await fs.readFile(ref, "utf8")) as unknown;
      return { snapshot: extractUnifiedMetrics(report, { fallback: true }) };
    }
  } catch {
    // Not a file; treat as a run reference
  }
  const id = await store.resolveRef(ref);
  const snapshot = await store.metricsFor(id);
  const { record } = await store.show(id);
  return { snapshot, runtime: record.target.runtime };
}

/** Read a report from a run reference or a JSON file path */
export async function readReportRef(store: RunStore, ref: string): Promise<unknown> {
  try {
    const stat = await fs.stat(ref);
    if (stat.isFile()) {
      return JSON.parse(await fs.readFile(ref, "utf8")) as unknown;
    }
  } catch {
    // Not a file; treat as a run reference
  }
  const id = await store.resolveRef(ref);
  return store.getReport(id);
}
