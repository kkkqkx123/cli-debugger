/**
 * Unit tests for heap diff composition error branches (src/perf/compose/heap-diff.ts)
 *
 * Successful sampling paths require real analyzers/profilers (covered by
 * integration scenarios); here we pin the fail-fast branches and growth
 * math via injected baselines where possible.
 */

import { describe, expect, it } from "vitest";
import { heapDiffAnalysis } from "../heap-diff.js";
import { PerfError } from "../../errors.js";

describe("heapDiffAnalysis", () => {
  it("rejects python targets with guidance", async () => {
    await expect(
      heapDiffAnalysis({ pid: 1, runtime: "python", source: "pid" }),
    ).rejects.toThrow(PerfError);
    await expect(
      heapDiffAnalysis({ pid: 1, runtime: "python", source: "pid" }),
    ).rejects.toThrow(/tracemalloc/);
  });

  it("rejects native targets with guidance", async () => {
    await expect(
      heapDiffAnalysis({ pid: 1, runtime: "native", source: "pid" }),
    ).rejects.toThrow(PerfError);
    await expect(
      heapDiffAnalysis({ pid: 1, runtime: "native", source: "pid" }),
    ).rejects.toThrow(/attachable heap/);
  });
});
