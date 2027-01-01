import { describe, it, expect, vi, afterEach } from "vitest";
import { startWatch } from "../debugger-watch.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("startWatch", () => {
  it("polls on the interval and cancels cleanly", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const handle = startWatch(async () => {
      calls += 1;
    }, { interval: 100, timeout: 0 });

    await vi.advanceTimersByTimeAsync(350);
    expect(calls).toBe(3);
    expect(handle.active).toBe(true);

    handle.cancel();
    await vi.advanceTimersByTimeAsync(300);
    expect(calls).toBe(3);
    expect(handle.active).toBe(false);
  });

  it("ignores poll errors and keeps polling", async () => {
    vi.useFakeTimers();
    let calls = 0;
    startWatch(async () => {
      calls += 1;
      throw new Error("transient");
    }, { interval: 100, timeout: 0 });

    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("auto-expires after the timeout", async () => {
    vi.useFakeTimers();
    const handle = startWatch(async () => undefined, { interval: 100, timeout: 250 });
    await vi.advanceTimersByTimeAsync(400);
    expect(handle.active).toBe(false);
  });
});
