import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RunStore } from "../store.js";
import { createBundle } from "../output/bundle.js";

describe("incident bundle", () => {
  let root: string;
  let out: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "perf-bundle-store-"));
    out = await fs.mkdtemp(path.join(os.tmpdir(), "perf-bundle-out-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(out, { recursive: true, force: true });
  });

  it("writes a README, reports and a hashed manifest", async () => {
    const store = new RunStore({ rootDir: root });
    const saved = await store.save({
      report: {
        target: { pid: 42, runtime: "jvm" },
        findings: [],
        timeline: [{ t: 0, cpuPercent: 10 }, { t: 1000, cpuPercent: 20 }],
      },
      target: { pid: 42, runtime: "jvm", source: "pid" },
      scenario: "checkup",
      verdict: { kind: "healthy", confidence: 0.6, summary: "ok" },
    });

    const directory = path.join(out, "bundle");
    const result = await createBundle(store, saved.id, { outPath: directory });
    expect(result.archive).toBeUndefined();

    const files = await fs.readdir(directory);
    expect(files).toContain("README.md");
    expect(files).toContain("report.json");
    expect(files).toContain("report.html");
    expect(files).toContain("timeline.jsonl");
    expect(files).toContain("manifest.json");

    const manifest = JSON.parse(
      await fs.readFile(path.join(directory, "manifest.json"), "utf8"),
    ) as { files: Array<{ path: string; sha256: string }> };
    expect(manifest.files.some((entry) => entry.path === "report.json")).toBe(true);
    expect(manifest.files.every((entry) => entry.sha256.length === 64)).toBe(true);
  });
});
