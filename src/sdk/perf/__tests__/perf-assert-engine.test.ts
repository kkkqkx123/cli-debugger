/**
 * Perf assert engine polling tests
 *
 * cpuBelow / noDeadlock / heapGrowth poll a PerfClient analyzer until the
 * assertion holds or the deadline expires. A stub client keeps these tests
 * offline and deterministic; short real timeouts drive the failure paths.
 */

import { describe, it, expect, vi } from "vitest";
import { createPerfAssert, PerfAssertionError } from "../assert.js";
import type { PerfClient } from "../client.js";
import type { PerfTarget } from "../../../perf/types/index.js";

const TARGET: PerfTarget = { pid: 4242, runtime: "jvm", source: "pid" };

interface StubShape {
  resolve: (input: PerfTarget) => Promise<PerfTarget>;
  analyzer: {
    system: { snapshot: (t: PerfTarget) => Promise<{ cpuPercent: number }> };
    threads: { dump: (t: PerfTarget) => Promise<{ deadlocks?: string[][] }> };
    heap: { summary: (t: PerfTarget) => Promise<{ heapUsage: { used: number } }> };
  };
}

function stubClient(overrides: Partial<StubShape["analyzer"]> = {}): PerfClient {
  const shape: StubShape = {
    resolve: async (input) => input,
    analyzer: {
      system: { snapshot: vi.fn(async () => ({ cpuPercent: 5 })) },
      threads: { dump: vi.fn(async () => ({ deadlocks: [] })) },
      heap: { summary: vi.fn(async () => ({ heapUsage: { used: 1000 } })) },
      ...overrides,
    },
  };
  return shape as unknown as PerfClient;
}

describe("perf assert engine", () => {
  describe("cpuBelow", () => {
    it("passes when the first sample is under the limit", async () => {
      const assert = createPerfAssert(stubClient());
      await expect(assert.cpuBelow(TARGET, 10, { timeoutMs: 100, pollInterval: 10 })).resolves.toBeUndefined();
    });

    it("retries until a high CPU sample drops below the limit", async () => {
      const snapshot = vi
        .fn<() => Promise<{ cpuPercent: number }>>()
        .mockResolvedValueOnce({ cpuPercent: 90 })
        .mockResolvedValue({ cpuPercent: 4 });
      const assert = createPerfAssert(
        stubClient({ system: { snapshot } as never }),
      );
      await expect(assert.cpuBelow(TARGET, 10, { timeoutMs: 2000, pollInterval: 10 })).resolves.toBeUndefined();
      expect(snapshot.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it("throws PerfAssertionError when CPU stays high past the deadline", async () => {
      const assert = createPerfAssert(
        stubClient({ system: { snapshot: vi.fn(async () => ({ cpuPercent: 90 })) } as never }),
      );
      await expect(
        assert.cpuBelow(TARGET, 10, { timeoutMs: 60, pollInterval: 20 }),
      ).rejects.toMatchObject({ detail: { expected: 10, actual: 90 } });
      await expect(
        assert.cpuBelow(TARGET, 10, { timeoutMs: 60, pollInterval: 20 }),
      ).rejects.toBeInstanceOf(PerfAssertionError);
    });
  });

  describe("noDeadlock", () => {
    it("passes when the dump reports no deadlock cycles", async () => {
      const assert = createPerfAssert(stubClient());
      await expect(assert.noDeadlock(TARGET, { timeoutMs: 100, pollInterval: 10 })).resolves.toBeUndefined();
    });

    it("passes when the dump omits the deadlocks field", async () => {
      const assert = createPerfAssert(
        stubClient({ threads: { dump: vi.fn(async () => ({})) } as never }),
      );
      await expect(assert.noDeadlock(TARGET, { timeoutMs: 100, pollInterval: 10 })).resolves.toBeUndefined();
    });

    it("throws PerfAssertionError when a deadlock persists", async () => {
      const dump = vi.fn(async () => ({ deadlocks: [["t1", "t2"]] }));
      const assert = createPerfAssert(
        stubClient({ threads: { dump } as never }),
      );
      await expect(
        assert.noDeadlock(TARGET, { timeoutMs: 60, pollInterval: 20 }),
      ).rejects.toBeInstanceOf(PerfAssertionError);
      // The failure path re-dumps once more to report the observed state.
      expect(dump.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("heapGrowth", () => {
    it("passes when heap growth stays within the byte budget", async () => {
      const summary = vi
        .fn<() => Promise<{ heapUsage: { used: number } }>>()
        .mockResolvedValueOnce({ heapUsage: { used: 1000 } })
        .mockResolvedValue({ heapUsage: { used: 1200 } });
      const assert = createPerfAssert(
        stubClient({ heap: { summary } as never }),
      );
      await expect(
        assert.heapGrowth(TARGET, 500, { timeoutMs: 1000, pollInterval: 10 }),
      ).resolves.toBeUndefined();
    });

    it("throws PerfAssertionError when growth exceeds the budget", async () => {
      const summary = vi
        .fn<() => Promise<{ heapUsage: { used: number } }>>()
        .mockResolvedValueOnce({ heapUsage: { used: 1000 } })
        .mockResolvedValue({ heapUsage: { used: 90_000 } });
      const assert = createPerfAssert(
        stubClient({ heap: { summary } as never }),
      );
      await expect(
        assert.heapGrowth(TARGET, 100, { timeoutMs: 60, pollInterval: 20 }),
      ).rejects.toBeInstanceOf(PerfAssertionError);
    });
  });
});
