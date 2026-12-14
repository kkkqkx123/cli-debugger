import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cleanArtifacts, listArtifacts } from "../store/artifacts.js";

describe("artifact management", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "perf-artifacts-"));
    const old = new Date(Date.now() - 10 * 86_400_000);
    await fs.writeFile(path.join(root, "old.hprof"), "hprof", "utf8");
    await fs.utimes(path.join(root, "old.hprof"), old, old);
    await fs.writeFile(path.join(root, "notes.txt"), "keep", "utf8");
    await fs.writeFile(path.join(root, "new.jfr"), "jfr", "utf8");
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("lists only known artifact types", async () => {
    const entries = await listArtifacts(root);
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => path.basename(entry.path)).sort()).toEqual(["new.jfr", "old.hprof"]);
  });

  it("cleans old artifacts while keeping recent ones and other files", async () => {
    const result = await cleanArtifacts(root, 86_400_000);
    expect(result.removed).toBe(1);
    expect(result.freedBytes).toBeGreaterThan(0);
    const remaining = await fs.readdir(root);
    expect(remaining.sort()).toEqual(["new.jfr", "notes.txt"]);
  });
});
