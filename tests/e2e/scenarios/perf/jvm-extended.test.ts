/**
 * Perf JVM extended e2e: flags, NMT, jattach, heap dump and heap diff
 *
 * Runs against a live SimpleProgram JVM. Artifact assertions check only
 * file existence, byte size and manifest hashes, never binary content.
 */

import { describe, expect, it, beforeAll, afterAll } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createPerfAnalyzer } from "../../../../src/perf/index.js";
import { wrapPerfResult } from "../../../../src/perf/schema.js";
import { findExecutable } from "../../../../src/perf/capability.js";
import { PerfError, PerfErrorCode } from "../../../../src/perf/errors.js";
import { createBundle } from "../../../../src/perf/output/bundle.js";
import { RunStore } from "../../../../src/perf/store/index.js";
import {
  checkJavaAvailable,
  launchSimpleProgram,
  terminateJava,
  type LaunchedJVM,
} from "../../fixtures/launch.js";

describe("Perf JVM extended toolchain", () => {
  let jvm: LaunchedJVM | null = null;
  let javaAvailable = true;

  beforeAll(async () => {
    javaAvailable = await checkJavaAvailable();
    if (!javaAvailable) {
      return;
    }
    jvm = await launchSimpleProgram({
      suspend: false,
      vmArgs: ["-XX:NativeMemoryTracking=summary"],
    });
  }, 60000);

  afterAll(async () => {
    if (jvm !== null) {
      await terminateJava(jvm);
      jvm = null;
    }
  });

  it("queries JVM flags with shape assertions", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(jvm.pid);
    expect(target.runtime).toBe("jvm");
    const flags = await analyzer.jvm.jinfo(target);
    expect(Array.isArray(flags.flags)).toBe(true);
    expect(flags.flags.length).toBeGreaterThan(0);
    for (const flag of flags.flags.slice(0, 5)) {
      expect(typeof flag.name).toBe("string");
      expect(typeof flag.value).toBe("string");
    }
  }, 60000);

  it("parses native memory categories when NMT is enabled", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(jvm.pid);
    const memory = await analyzer.jvm.nativeMemory(target);
    expect(memory.categories.length).toBeGreaterThan(0);
    const heap = memory.categories.find((entry) => /Java Heap/i.test(entry.name));
    expect(heap).toBeDefined();
    expect(heap?.bytes).toBeGreaterThan(0);
    expect(heap?.reservedBytes).toBeGreaterThan(0);
    for (const entry of memory.categories.slice(0, 5)) {
      expect(typeof entry.name).toBe("string");
      expect(entry.name.length).toBeGreaterThan(0);
      expect(entry.bytes).toBeGreaterThan(0);
      expect(entry.reservedBytes).toBeGreaterThan(0);
    }
  }, 60000);

  it("rejects native memory when NMT is disabled", async ({ skip }) => {
    if (!javaAvailable) {
      skip();
      return;
    }
    const plain = await launchSimpleProgram({ suspend: false });
    try {
      const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
      const target = await analyzer.probe.pid(plain.pid);
      await expect(analyzer.jvm.nativeMemory(target)).rejects.toMatchObject({
        code: PerfErrorCode.CommandFailed,
      });
    } finally {
      await terminateJava(plain);
    }
  }, 90000);

  it("runs container-friendly jattach or reports a missing binary", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(jvm.pid);
    if (findExecutable("jattach") === undefined) {
      await expect(analyzer.jvm.jattach(target, { command: "threaddump" })).rejects.toBeInstanceOf(
        PerfError,
      );
      return;
    }
    const output = await analyzer.jvm.jattach(target, { command: "threaddump" });
    expect(typeof output).toBe("string");
    expect(output.length).toBeGreaterThan(0);
  }, 60000);

  it("dumps the heap and records a hashed manifest", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jvm-heap-e2e-"));
    try {
      const analyzer = createPerfAnalyzer({
        config: { timeout: 60000, allowDestructive: true, outputDir: dir },
      });
      const target = await analyzer.probe.pid(jvm.pid);
      const file = path.join(dir, `heap-${jvm.pid}.hprof`);
      const dump = await analyzer.heap.dump(target, { file });
      expect(dump.file).toBe(file);
      const stat = await fs.stat(file);
      expect(stat.size).toBeGreaterThan(0);
      expect(dump.sizeBytes).toBe(stat.size);
      expect(dump.durationMs).toBeGreaterThanOrEqual(0);

      const content = await fs.readFile(file);
      const digest = createHash("sha256").update(content).digest("hex");
      expect(digest).toHaveLength(64);

      const store = new RunStore({ rootDir: path.join(dir, "runs") });
      const saved = await store.save({
        report: dump,
        target,
        scenario: "mem.dump",
        artifacts: [{ path: file, bytes: stat.size, sha256: digest }],
      });
      expect(saved.artifacts).toHaveLength(1);
      const bundle = await createBundle(store, saved.id, {
        outPath: path.join(dir, "bundle"),
        includeArtifacts: true,
      });
      const manifestRaw = await fs.readFile(path.join(bundle.directory, "manifest.json"), "utf8");
      const manifest = JSON.parse(manifestRaw) as { files: Array<{ path: string; bytes: number; sha256: string }> };
      expect(Array.isArray(manifest.files)).toBe(true);
      expect(manifest.files.length).toBeGreaterThan(0);
      for (const entry of manifest.files) {
        expect(typeof entry.path).toBe("string");
        expect(entry.bytes).toBeGreaterThan(0);
        expect(entry.sha256).toHaveLength(64);
      }

      const envelope = wrapPerfResult("mem.dump", dump, { target });
      expect(envelope.schemaVersion).toBe(1);
      expect(envelope.kind).toBe("mem.dump");
      expect(typeof envelope.runId).toBe("string");
      expect(typeof envelope.createdAt).toBe("string");
      expect(envelope.result.file).toBe(file);
      expect(Array.isArray(envelope.degradations)).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 120000);

  it("diffs two heap samples without binary comparison", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 60000 } });
    const target = await analyzer.probe.pid(jvm.pid);
    const diff = await analyzer.compose.heapDiff(target, {
      intervalMs: 1000,
      top: 5,
      thresholdBytes: 1,
    });
    expect(diff.runtime).toBe("jvm");
    expect(diff.baseline.rows.length).toBeGreaterThan(0);
    expect(diff.current.rows.length).toBeGreaterThan(0);
    expect(diff.baseline.totalBytes).toBeGreaterThan(0);
    expect(diff.current.totalBytes).toBeGreaterThan(0);
    expect(Array.isArray(diff.growth)).toBe(true);
    expect(Array.isArray(diff.findings)).toBe(true);
  }, 120000);

  it("reads container signals without sampling", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer();
    const target = await analyzer.probe.pid(jvm.pid);
    const cgroup = await analyzer.system.cgroup(target);
    expect(cgroup === undefined || typeof cgroup === "object").toBe(true);
    const container = await analyzer.system.container(target);
    expect(typeof container).toBe("object");
  }, 30000);

  it("rejects live histogram without destructive consent", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(jvm.pid);
    try {
      await analyzer.heap.histogram(target, { live: true });
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect((error as PerfError).code).toBe(PerfErrorCode.PermissionDenied);
      return;
    }
    expect.unreachable("expected PerfError was not thrown");
  }, 30000);

  it("rejects heap dump without destructive consent", async ({ skip }) => {
    if (!javaAvailable || jvm === null) {
      skip();
      return;
    }
    const analyzer = createPerfAnalyzer({ config: { timeout: 30000 } });
    const target = await analyzer.probe.pid(jvm.pid);
    try {
      await analyzer.heap.dump(target, { file: "heap-no-consent.hprof" });
    } catch (error) {
      expect(error).toBeInstanceOf(PerfError);
      expect((error as PerfError).code).toBe(PerfErrorCode.PermissionDenied);
      return;
    }
    expect.unreachable("expected PerfError was not thrown");
  }, 30000);
});
