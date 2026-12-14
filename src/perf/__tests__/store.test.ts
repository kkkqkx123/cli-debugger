import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RunStore } from "../store/index.js";
import type { PerfTarget } from "../types/index.js";

const target: PerfTarget = { pid: 42, runtime: "jvm", source: "pid" };

describe("RunStore", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "perf-store-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("saves, lists and shows runs", async () => {
    const store = new RunStore({ rootDir: root });
    const saved = await store.save({ report: { value: 1 }, target, scenario: "checkup", tags: ["t1"] });
    expect(saved.id.startsWith("run-")).toBe(true);
    expect(saved.reportPath).not.toBe("");

    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.tags).toEqual(["t1"]);

    const shown = await store.show(saved.id);
    expect(shown.report).toEqual({ value: 1 });
    expect(shown.record.target.pid).toBe(42);
  });

  it("resolves latest and latest~N", async () => {
    const store = new RunStore({ rootDir: root });
    const first = await store.save({ report: {}, target, scenario: "one" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await store.save({ report: {}, target, scenario: "two" });

    expect(await store.resolveRef("latest")).toBe(second.id);
    expect(await store.resolveRef("latest~1")).toBe(first.id);
  });

  it("filters by pid and removes runs", async () => {
    const store = new RunStore({ rootDir: root });
    const a = await store.save({ report: {}, target, scenario: "a" });
    await store.save({ report: {}, target: { pid: 7, runtime: "go", source: "pid" }, scenario: "b" });

    expect(await store.list({ pid: 42 })).toHaveLength(1);
    expect(await store.remove(a.id)).toBe(true);
    expect(await store.list()).toHaveLength(1);
  });

  it("degrades to memory when the storage root is not writable", async () => {
    const file = path.join(root, "not-a-directory");
    await fs.writeFile(file, "x", "utf8");
    const store = new RunStore({ rootDir: file });
    const saved = await store.save({ report: { ok: true }, target, scenario: "memory" });
    expect(saved.reportPath).toBe("");
    const shown = await store.show(saved.id);
    expect(shown.report).toEqual({ ok: true });
  });
});
