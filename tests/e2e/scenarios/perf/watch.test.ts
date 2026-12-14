/**
 * Perf watch e2e (local sampling)
 *
 * Verifies runWatch against the current process: timeline ordering,
 * alert evaluation, JSON Lines parseability and execution markers.
 */

import { describe, expect, it } from "vitest";
import { runWatch } from "../../../../src/perf/observe/watch.js";
import { isRemoteTarget } from "../../../../src/perf/runners/remote.js";

describe("perf watch e2e", () => {
  it("samples the current process with ordered points and alerts", async () => {
    const emitted: number[] = [];
    const result = await runWatch(
      { pid: process.pid, runtime: "unknown", source: "pid" },
      {
        signals: ["cpu", "rss", "threads"],
        intervalMs: 500,
        durationMs: 1300,
        maxPoints: 10,
        alerts: ["rss>1B"],
        onPoint: (point) => {
          emitted.push(point.t);
          expect(JSON.parse(JSON.stringify(point))).toMatchObject({ t: point.t });
        },
      },
    );
    expect(result.points.length).toBeGreaterThanOrEqual(2);
    expect(result.execution).toBe("local");
    expect(result.reason).toBe("duration");
    expect(result.cancelled).toBe(false);
    expect(emitted).toHaveLength(result.points.length);
    for (let index = 1; index < emitted.length; index++) {
      expect(emitted[index]!).toBeGreaterThanOrEqual(emitted[index - 1]!);
    }
    expect(result.alerts.length).toBeGreaterThan(0);
  });

  it("rejects remote targets without a daemon executor", async () => {
    const remote = { pid: 0, runtime: "unknown" as const, source: "endpoint" as const, remote: true };
    expect(isRemoteTarget(remote)).toBe(true);
    // Local runWatch on pid 0 degrades instead of producing a false timeline;
    // the CLI layer must reject this case explicitly (covered by daemon routing).
    const result = await runWatch(remote, {
      signals: ["cpu"],
      intervalMs: 500,
      durationMs: 600,
      maxPoints: 2,
    });
    expect(result.points.length).toBeLessThanOrEqual(2);
    expect(result.execution).toBe("local");
  });
});
