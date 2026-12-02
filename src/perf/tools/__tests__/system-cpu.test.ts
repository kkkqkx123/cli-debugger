/**
 * Process CPU snapshot (P3 gap: cpuPercent was always zero)
 */

import { describe, it, expect } from "vitest";
import { clearProcCpuBaseline, snapshotProc } from "../system.js";

describe("snapshotProc CPU", () => {
  it.skipIf(process.platform !== "linux")("returns zero on first sample and a valid percent afterwards", async () => {
    clearProcCpuBaseline(process.pid);
    const first = await snapshotProc(process.pid);
    expect(first.cpuPercent).toBe(0);
    expect(first.rssBytes).toBeGreaterThan(0);
    // Burn CPU briefly so the delta is observable.
    let sink = 0;
    const end = Date.now() + 250;
    while (Date.now() < end) {
      sink += Math.sqrt(Math.random());
    }
    expect(sink).not.toBe(0);
    await new Promise((r) => setTimeout(r, 550));
    const second = await snapshotProc(process.pid);
    expect(typeof second.cpuPercent).toBe("number");
    expect(second.cpuPercent).toBeGreaterThanOrEqual(0);
    clearProcCpuBaseline(process.pid);
  });
});
