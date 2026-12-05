/**
 * Unit tests for baseline compare composition (src/perf/compose/baseline.ts)
 *
 * The checkup collector, cpu-diff helper and filesystem are mocked so
 * capture/diff behaviour is exercised deterministically.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

const performanceCheckupMock = vi.fn();
const cpuDiffMock = vi.fn();
const readFileMock = vi.fn();
const writeFileMock = vi.fn();

vi.mock("../checkup/index.js", () => ({
  performanceCheckup: performanceCheckupMock,
}));

vi.mock("../cpu-diff.js", () => ({
  cpuDiff: cpuDiffMock,
}));

vi.mock("node:fs/promises", () => ({
  default: {
    readFile: readFileMock,
    writeFile: writeFileMock,
  },
}));

const { baselineCompare } = await import("../baseline.js");

const target = { pid: 1, runtime: "native", source: "pid" } as never;

function sections(overrides: Record<string, unknown> = {}) {
  return {
    process: { pid: 1, rssBytes: 50 * 1024 * 1024, cpuPercent: 2 },
    ...overrides,
  } as never;
}

beforeEach(() => {
  performanceCheckupMock.mockReset();
  performanceCheckupMock.mockResolvedValue({ sections: sections() });
  cpuDiffMock.mockReset();
  cpuDiffMock.mockReturnValue({ added: [], removed: [], changed: [], findings: [] });
  readFileMock.mockReset();
  writeFileMock.mockReset();
});

describe("baselineCompare capture", () => {
  it("captures the current sections without baseline or findings", async () => {
    const result = await baselineCompare(target);
    expect(performanceCheckupMock).toHaveBeenCalledWith(
      target,
      { cpuDurationMs: 3000, includeCpuProfile: true },
      { config: {} },
    );
    expect(result.baseline).toBeUndefined();
    expect(result.diff).toBeUndefined();
    expect(result.findings).toEqual([]);
    expect(result.capturedAt).toBeInstanceOf(Date);
  });

  it("disables the cpu profile for non-full captures", async () => {
    await baselineCompare(target, { capture: "memory" });
    expect(performanceCheckupMock).toHaveBeenCalledWith(
      target,
      { cpuDurationMs: 3000, includeCpuProfile: false },
      { config: {} },
    );
    await baselineCompare(target, { capture: "cpu" });
    expect(performanceCheckupMock).toHaveBeenLastCalledWith(
      target,
      { cpuDurationMs: 3000, includeCpuProfile: true },
      { config: {} },
    );
  });

  it("writes the capture file when outputFile is set", async () => {
    writeFileMock.mockResolvedValue(undefined);
    await baselineCompare(target, { outputFile: "/tmp/baseline.json" });
    expect(writeFileMock).toHaveBeenCalledTimes(1);
    const [file, content] = writeFileMock.mock.calls[0] as [string, string];
    expect(file).toBe("/tmp/baseline.json");
    const document = JSON.parse(content) as { sections: unknown; capturedAt: string };
    expect(document.capturedAt).toBeTruthy();
    expect(document.sections).toBeTruthy();
  });
});

describe("baselineCompare diff", () => {
  it("computes a cpu diff when both sides have cpu sections", async () => {
    const cpu = { tool: "perf", durationMs: 1000, sampleCount: 1, foldedStacks: [], hotSpots: [] };
    const baselineSections = sections({ cpu });
    performanceCheckupMock.mockResolvedValue({ sections: sections({ cpu }) });
    readFileMock.mockResolvedValue(JSON.stringify({ sections: baselineSections }));
    const result = await baselineCompare(target, { baselineFile: "/tmp/base.json" });
    expect(readFileMock).toHaveBeenCalledWith("/tmp/base.json", "utf8");
    expect(cpuDiffMock).toHaveBeenCalledTimes(1);
    expect(result.diff?.cpu).toEqual({ added: [], removed: [], changed: [], findings: [] });
    expect(result.baseline).toEqual(baselineSections);
  });

  it("always reports the process deltas when a baseline exists", async () => {
    const baselineSections = sections({
      process: { pid: 1, rssBytes: 50 * 1024 * 1024, cpuPercent: 1 },
    });
    readFileMock.mockResolvedValue(JSON.stringify({ sections: baselineSections }));
    const result = await baselineCompare(target, { baselineFile: "/tmp/base.json" });
    expect(result.diff?.system).toEqual({ rssDeltaBytes: 0, cpuDeltaPercent: 1 });
    expect(result.findings).toEqual([]);
  });

  it("flags fast memory growth above 100 MB", async () => {
    const baselineSections = sections({
      process: { pid: 1, rssBytes: 50 * 1024 * 1024, cpuPercent: 0 },
    });
    performanceCheckupMock.mockResolvedValue({
      sections: sections({
        process: { pid: 1, rssBytes: 200 * 1024 * 1024, cpuPercent: 0 },
      }),
    });
    readFileMock.mockResolvedValue(JSON.stringify({ sections: baselineSections }));
    const result = await baselineCompare(target, { baselineFile: "/tmp/base.json" });
    expect(result.findings).toEqual([
      {
        severity: "warning",
        code: "MEMORY_GROWTH_FAST",
        message: `RSS grew by ${150 * 1024 * 1024} bytes since baseline`,
      },
    ]);
    expect(result.diff?.system).toEqual({
      rssDeltaBytes: 150 * 1024 * 1024,
      cpuDeltaPercent: 0,
    });
  });

  it("handles baselines without cpu sections", async () => {
    readFileMock.mockResolvedValue(JSON.stringify({ sections: sections() }));
    const result = await baselineCompare(target, { baselineFile: "/tmp/base.json" });
    expect(cpuDiffMock).not.toHaveBeenCalled();
    expect(result.diff?.cpu).toBeUndefined();
    expect(result.diff?.system).toEqual({ rssDeltaBytes: 0, cpuDeltaPercent: 0 });
  });

  it("handles baseline documents without a sections field", async () => {
    readFileMock.mockResolvedValue(JSON.stringify({}));
    const result = await baselineCompare(target, { baselineFile: "/tmp/base.json" });
    expect(result.baseline).toBeUndefined();
    expect(result.diff).toBeUndefined();
  });

  it("propagates unreadable baseline files", async () => {
    readFileMock.mockRejectedValue(new Error("ENOENT"));
    await expect(baselineCompare(target, { baselineFile: "/tmp/missing.json" })).rejects.toThrow(
      "ENOENT",
    );
  });
});
