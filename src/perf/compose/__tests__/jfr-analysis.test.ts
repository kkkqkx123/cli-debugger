/**
 * Unit tests for JFR analysis composition (src/perf/compose/jfr-analysis.ts)
 *
 * The JVM profiler is mocked so the finding thresholds and include
 * filters are exercised deterministically.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

const jfrMock = vi.fn();
const jfrFromFileMock = vi.fn();

vi.mock("../../profilers/jvm.js", () => ({
  JvmProfiler: class {
    jfr = jfrMock;
    jfrFromFile = jfrFromFileMock;
  },
}));

const { jfrAnalysis } = await import("../jfr-analysis.js");

const jvmTarget = { pid: 1, runtime: "jvm", source: "pid" } as never;

function summary(overrides: Partial<{
  file: string;
  durationMs: number;
  gc: { count: number; totalPauseMs: number; maxPauseMs: number };
  compilation: { totalMs: number; hotMethods: Array<{ method: string; compileMs: number }> };
  threads: { maxThreadCount: number; blockedEvents: number };
  exceptions: Array<{ type: string; count: number }>;
}> = {}) {
  return {
    file: "rec.jfr",
    durationMs: 10000,
    gc: { count: 5, totalPauseMs: 0, maxPauseMs: 0 },
    compilation: { totalMs: 0, hotMethods: [] },
    threads: { maxThreadCount: 10, blockedEvents: 0 },
    exceptions: [],
    ...overrides,
  };
}

beforeEach(() => {
  jfrMock.mockReset();
  jfrFromFileMock.mockReset();
});

describe("jfrAnalysis capture dispatch", () => {
  it("records a live JFR with default duration when no file is given", async () => {
    jfrMock.mockResolvedValue(summary());
    const result = await jfrAnalysis(jvmTarget);
    expect(jfrMock).toHaveBeenCalledWith(jvmTarget, { durationMs: 15000 });
    expect(jfrFromFileMock).not.toHaveBeenCalled();
    expect(result.summary.durationMs).toBe(10000);
  });

  it("reads from file when options.file is set", async () => {
    jfrFromFileMock.mockResolvedValue(summary({ file: "dump.jfr" }));
    const result = await jfrAnalysis(jvmTarget, { file: "dump.jfr" });
    expect(jfrFromFileMock).toHaveBeenCalledWith("dump.jfr");
    expect(jfrMock).not.toHaveBeenCalled();
    expect(result.summary.file).toBe("dump.jfr");
  });

  it("forwards capture options to the live recorder", async () => {
    jfrMock.mockResolvedValue(summary());
    await jfrAnalysis(jvmTarget, {
      durationMs: 3000,
      settings: "profile",
      jmxUser: "admin",
      jmxPassword: "secret",
    });
    expect(jfrMock).toHaveBeenCalledWith(jvmTarget, {
      durationMs: 3000,
      settings: "profile",
      jmxUser: "admin",
      jmxPassword: "secret",
    });
  });
});

describe("jfrAnalysis findings", () => {
  it("flags critical when GC pause share exceeds 20%", async () => {
    jfrMock.mockResolvedValue(summary({ gc: { count: 10, totalPauseMs: 2500, maxPauseMs: 0 } }));
    const result = await jfrAnalysis(jvmTarget);
    expect(result.findings).toEqual([
      { severity: "critical", code: "GC_PAUSE_PERCENT_HIGH", message: "JFR GC time share is 25.0%" },
    ]);
  });

  it("flags warning when GC pause share is above 10% but below 20%", async () => {
    jfrMock.mockResolvedValue(summary({ gc: { count: 5, totalPauseMs: 1200, maxPauseMs: 0 } }));
    const result = await jfrAnalysis(jvmTarget);
    expect(result.findings).toEqual([
      { severity: "warning", code: "GC_FREQUENT", message: "JFR GC time share is 12.0%" },
    ]);
  });

  it("flags long individual GC pauses", async () => {
    jfrMock.mockResolvedValue(summary({ gc: { count: 3, totalPauseMs: 100, maxPauseMs: 1400 } }));
    const result = await jfrAnalysis(jvmTarget);
    expect(result.findings).toEqual([
      { severity: "warning", code: "GC_PAUSE_LONG", message: "Max JFR GC pause is 1400.0ms" },
    ]);
  });

  it("treats a zero duration summary as having no GC pause share", async () => {
    jfrMock.mockResolvedValue(
      summary({ durationMs: 0, gc: { count: 5, totalPauseMs: 5000, maxPauseMs: 0 } }),
    );
    const result = await jfrAnalysis(jvmTarget);
    expect(result.findings).toEqual([]);
  });

  it("flags hot JIT compilation above 10%", async () => {
    jfrMock.mockResolvedValue(summary({ compilation: { totalMs: 1500, hotMethods: [] } }));
    const result = await jfrAnalysis(jvmTarget);
    expect(result.findings).toEqual([
      { severity: "info", code: "JIT_COMPILE_HOT", message: "JIT compilation share is 15.0%" },
    ]);
  });

  it("skips compilation findings for zero-duration summaries", async () => {
    jfrMock.mockResolvedValue(
      summary({ durationMs: 0, compilation: { totalMs: 5000, hotMethods: [] } }),
    );
    const result = await jfrAnalysis(jvmTarget);
    expect(result.findings).toEqual([]);
  });

  it("flags hot blocked-thread events", async () => {
    jfrMock.mockResolvedValue(summary({ threads: { maxThreadCount: 20, blockedEvents: 250 } }));
    const result = await jfrAnalysis(jvmTarget);
    expect(result.findings).toEqual([
      { severity: "warning", code: "THREAD_BLOCKED_HOT", message: "JFR recorded 250 blocked events" },
    ]);
  });

  it("flags frequent exceptions", async () => {
    jfrMock.mockResolvedValue(summary({ exceptions: [{ type: "java.lang.NullPointerException", count: 500 }] }));
    const result = await jfrAnalysis(jvmTarget);
    expect(result.findings).toEqual([
      {
        severity: "warning",
        code: "EXCEPTION_HOT",
        message: "Frequent exceptions: java.lang.NullPointerException x500",
      },
    ]);
  });

  it("ignores exception entries at or below the threshold", async () => {
    jfrMock.mockResolvedValue(summary({ exceptions: [{ type: "java.lang.Exception", count: 100 }] }));
    const result = await jfrAnalysis(jvmTarget);
    expect(result.findings).toEqual([]);
  });

  it("emits every applicable finding for a hot summary", async () => {
    jfrMock.mockResolvedValue(
      summary({
        gc: { count: 20, totalPauseMs: 4000, maxPauseMs: 2000 },
        compilation: { totalMs: 2000, hotMethods: [] },
        threads: { maxThreadCount: 50, blockedEvents: 400 },
        exceptions: [{ type: "IOException", count: 900 }],
      }),
    );
    const result = await jfrAnalysis(jvmTarget);
    expect(result.findings.map((finding) => finding.code)).toEqual([
      "GC_PAUSE_PERCENT_HIGH",
      "GC_PAUSE_LONG",
      "JIT_COMPILE_HOT",
      "THREAD_BLOCKED_HOT",
      "EXCEPTION_HOT",
    ]);
  });
});

describe("jfrAnalysis include filter", () => {
  it("restricts findings to the requested event groups", async () => {
    jfrMock.mockResolvedValue(
      summary({
        gc: { count: 20, totalPauseMs: 4000, maxPauseMs: 0 },
        threads: { maxThreadCount: 50, blockedEvents: 400 },
        exceptions: [{ type: "IOException", count: 900 }],
      }),
    );
    const result = await jfrAnalysis(jvmTarget, { include: ["gc"] });
    expect(result.findings.map((finding) => finding.code)).toEqual(["GC_PAUSE_PERCENT_HIGH"]);
  });

  it("supports the locks group without producing findings on its own", async () => {
    jfrMock.mockResolvedValue(summary());
    const result = await jfrAnalysis(jvmTarget, { include: ["locks"] });
    expect(result.findings).toEqual([]);
  });

  it("produces no findings for an empty include list", async () => {
    jfrMock.mockResolvedValue(
      summary({
        gc: { count: 20, totalPauseMs: 9000, maxPauseMs: 5000 },
        threads: { maxThreadCount: 50, blockedEvents: 400 },
        exceptions: [{ type: "IOException", count: 900 }],
      }),
    );
    const result = await jfrAnalysis(jvmTarget, { include: [] });
    expect(result.findings).toEqual([]);
  });
});
