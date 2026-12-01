import { describe, it, expect } from "vitest";
import { createRunId, degradationsOf, PERF_SCHEMA_VERSION, wrapPerfResult } from "../schema.js";

describe("perf result schema", () => {
  it("wraps results in a versioned envelope", () => {
    const envelope = wrapPerfResult("cpu.profile", { samples: 3 }, {
      runId: "run-fixed",
      now: new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(envelope.schemaVersion).toBe(PERF_SCHEMA_VERSION);
    expect(envelope.kind).toBe("cpu.profile");
    expect(envelope.runId).toBe("run-fixed");
    expect(envelope.createdAt).toBe("2026-12-01T00:00:00.000Z");
    expect(envelope.result).toEqual({ samples: 3 });
    expect(envelope.degradations).toEqual([]);
  });

  it("creates sortable run ids", () => {
    const id = createRunId(new Date("2026-12-01T01:02:03.000Z"));
    expect(id.startsWith("run-20261201010203-")).toBe(true);
  });

  it("extracts degradations from result objects", () => {
    expect(
      degradationsOf({
        degradations: [
          { capability: "cpu", reason: "tool missing", suggestion: "install it" },
          { capability: 1 },
        ],
      }),
    ).toEqual([{ capability: "cpu", reason: "tool missing", suggestion: "install it" }]);
    expect(degradationsOf(null)).toEqual([]);
    expect(degradationsOf({})).toEqual([]);
  });
});
