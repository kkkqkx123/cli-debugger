/**
 * Unit tests for visualization helpers
 */

import { describe, expect, it } from "vitest";
import {
  foldedToSpeedscope,
  renderFlamegraphSvg,
  saveSpeedscope,
} from "../output/visualize.js";
import { PerfError } from "../errors.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const FOLDED = ["main;foo;bar 100", "main;foo;baz 50", "other 10"];

describe("visualization", () => {
  it("converts folded stacks to speedscope documents", () => {
    const document = foldedToSpeedscope(FOLDED, { name: "cpu" });
    expect(document.profiles).toHaveLength(1);
    expect(document.profiles[0]?.name).toBe("cpu");
    expect(document.profiles[0]?.samples).toHaveLength(3);
    expect(document.profiles[0]?.weights).toEqual([100, 50, 10]);
    expect(document.profiles[0]?.endValue).toBe(160);
    const names = document.shared.frames.map((frame) => frame.name);
    expect(names).toContain("bar");
    expect(names).toContain("other");
    // Shared frame order matches first-seen order.
    const bar = names.indexOf("bar");
    const main = names.indexOf("main");
    expect(main).toBeLessThan(bar);
  });

  it("rejects empty folded input", () => {
    expect(() => foldedToSpeedscope(["   ", ""])).toThrow(PerfError);
  });

  it("saves speedscope json files", async () => {
    const file = path.join(os.tmpdir(), `speedscope-${Date.now()}.json`);
    try {
      const saved = await saveSpeedscope(FOLDED, { outFile: file, name: "cpu" });
      expect(saved.file).toBe(file);
      expect(saved.bytes).toBeGreaterThan(0);
      const parsed = JSON.parse(await fs.readFile(file, "utf8")) as {
        profiles: Array<{ name: string }>;
      };
      expect(parsed.profiles[0]?.name).toBe("cpu");
    } finally {
      await fs.unlink(file).catch(() => undefined);
    }
  });

  it("reports missing flame-graph renderers with guidance", async () => {
    await expect(
      renderFlamegraphSvg(FOLDED, {
        toolPaths: { inferno: "/nonexistent-xyz", "flamegraph.pl": "/nonexistent-xyz" },
      }),
    ).rejects.toThrow(PerfError);
  });
});
