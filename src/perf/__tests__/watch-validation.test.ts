/**
 * Watch parameter validation
 *
 * Covers signal normalization and alert pre-validation shared by local
 * sampling and the daemon server.
 */

import { describe, it, expect } from "vitest";
import {
  SUPPORTED_WATCH_SIGNALS,
  assertValidWatchAlerts,
  normalizeWatchSignals,
  runWatch,
} from "../observe/watch.js";

describe("watch parameter validation", () => {
  it("accepts known signals case-insensitively", () => {
    expect(normalizeWatchSignals(["CPU", "RSS"])).toEqual(["cpu", "rss"]);
    expect(normalizeWatchSignals(undefined)).toEqual(["cpu", "rss", "threads"]);
  });

  it("rejects unknown or empty signals", () => {
    expect(() => normalizeWatchSignals(["cpu", "bogus"])).toThrow(/Unsupported watch signal/);
    expect(() => normalizeWatchSignals([])).toThrow(/cannot be empty/);
    expect(SUPPORTED_WATCH_SIGNALS).toContain("cpu");
    expect(SUPPORTED_WATCH_SIGNALS).toContain("rss");
  });

  it("validates alert expressions upfront", () => {
    expect(assertValidWatchAlerts(["rss>1B"])).toEqual(["rss>1B"]);
    expect(assertValidWatchAlerts([])).toEqual([]);
    expect(() => assertValidWatchAlerts(["not-an-alert"])).toThrow(/Invalid alert/);
  });

  it("rejects invalid signals and alerts in local sampling", async () => {
    await expect(
      runWatch({ pid: process.pid, runtime: "unknown", source: "pid" }, { signals: ["nope"], intervalMs: 500, durationMs: 600 }),
    ).rejects.toThrow(/Unsupported watch signal/);
    await expect(
      runWatch({ pid: process.pid, runtime: "unknown", source: "pid" }, { signals: ["cpu"], alerts: ["bad"], intervalMs: 500, durationMs: 600 }),
    ).rejects.toThrow(/Invalid alert/);
  });
});
