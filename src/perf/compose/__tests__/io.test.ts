/**
 * Unit tests for IO profile composition (src/perf/compose/io.ts)
 *
 * The system probe is mocked so the finding threshold and fallback
 * behaviour are exercised deterministically.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

const ioMock = vi.fn();
const systemMock = vi.fn();

vi.mock("../../analysis/system.js", () => ({
  SystemProbe: class {
    io = ioMock;
    system = systemMock;
  },
}));

const { ioProfile } = await import("../io.js");

const target = { pid: 1, runtime: "native", source: "pid" } as never;

function profile(
  durationMs: number,
  syscalls: Array<{ name: string; count: number; totalMs: number }>,
) {
  return { durationMs, readBytes: 10, writeBytes: 5, syscallBreakdown: syscalls };
}

beforeEach(() => {
  ioMock.mockReset();
  systemMock.mockReset();
});

describe("ioProfile", () => {
  it("passes default options to the probe", async () => {
    ioMock.mockResolvedValue(profile(5000, []));
    systemMock.mockResolvedValue({ cpuPercent: 1 });
    const result = await ioProfile(target);
    expect(ioMock).toHaveBeenCalledWith(target, {
      durationMs: 5000,
      includeSyscalls: true,
      top: 20,
    });
    expect(result.profile.durationMs).toBe(5000);
    expect(result.system).toEqual({ cpuPercent: 1 });
    expect(result.findings).toEqual([]);
  });

  it("forwards explicit options to the probe", async () => {
    ioMock.mockResolvedValue(profile(1000, []));
    await ioProfile(target, { durationMs: 1000, includeSyscalls: false, top: 5 });
    expect(ioMock).toHaveBeenCalledWith(target, {
      durationMs: 1000,
      includeSyscalls: false,
      top: 5,
    });
  });

  it("flags IO_WAIT_HIGH when read/write syscalls exceed 30% of the window", async () => {
    ioMock.mockResolvedValue(
      profile(1000, [
        { name: "read", count: 30, totalMs: 200 },
        { name: "write", count: 20, totalMs: 150 },
        { name: "poll", count: 50, totalMs: 500 },
      ]),
    );
    const result = await ioProfile(target);
    expect(result.findings).toEqual([
      {
        severity: "warning",
        code: "IO_WAIT_HIGH",
        message: "IO syscalls consume 35.0% of the window",
      },
    ]);
  });

  it("counts recv/send/pread/pwrite/fsync as IO syscalls", async () => {
    ioMock.mockResolvedValue(
      profile(1000, [
        { name: "recvfrom", count: 5, totalMs: 180 },
        { name: "sendto", count: 5, totalMs: 170 },
        { name: "pread64", count: 5, totalMs: 60 },
        { name: "fsync", count: 1, totalMs: 40 },
        { name: "nanosleep", count: 10, totalMs: 550 },
      ]),
    );
    const result = await ioProfile(target);
    // 180 + 170 + 60 + 40 = 450ms of 1000ms => 45%
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.code).toBe("IO_WAIT_HIGH");
  });

  it("does not flag IO_WAIT_HIGH at or below 30% of the window", async () => {
    ioMock.mockResolvedValue(
      profile(1000, [
        { name: "read", count: 5, totalMs: 300 },
        { name: "idle", count: 1, totalMs: 700 },
      ]),
    );
    const result = await ioProfile(target);
    expect(result.findings).toEqual([]);
  });

  it("does not flag when the probe reports a zero window", async () => {
    ioMock.mockResolvedValue(profile(0, [{ name: "read", count: 5, totalMs: 999 }]));
    const result = await ioProfile(target);
    expect(result.findings).toEqual([]);
  });

  it("omits the system section when probe.system() fails", async () => {
    ioMock.mockResolvedValue(profile(5000, []));
    systemMock.mockRejectedValue(new Error("proc read failed"));
    const result = await ioProfile(target);
    expect(result.system).toBeUndefined();
    expect("system" in result).toBe(false);
  });

  it("propagates probe.io failures", async () => {
    ioMock.mockRejectedValue(new Error("no such process"));
    await expect(ioProfile(target)).rejects.toThrow("no such process");
  });
});
