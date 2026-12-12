/**
 * Unit tests for DebuggerGroup multi-target orchestration. The group only
 * sequences or fans out work, so plain fake debuggers suffice here.
 */

import { describe, it, expect, vi } from "vitest";
import { DebuggerGroup } from "../group.js";
import type { Debugger } from "../debugger.js";

function fakeDebugger() {
  return {
    terminate: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
  };
}

describe("DebuggerGroup", () => {
  it("accepts an initial member list in the constructor", () => {
    const a = fakeDebugger();
    const b = fakeDebugger();
    const group = new DebuggerGroup([
      { name: "a", debugger: a as unknown as Debugger },
      { name: "b", debugger: b as unknown as Debugger },
    ]);
    expect(group.size).toBe(2);
    expect(group.names()).toEqual(["a", "b"]);
    expect(group.get("a")).toBe(a);
    expect(group.get("b")).toBe(b);
  });

  it("tracks membership and name lookups", () => {
    const a = fakeDebugger();
    const b = fakeDebugger();
    const group = new DebuggerGroup()
      .add("a", a as unknown as Debugger)
      .add("b", b as unknown as Debugger);

    expect(group.size).toBe(2);
    expect(group.names()).toEqual(["a", "b"]);
    expect(group.get("a")).toBe(a);
    expect(group.has("b")).toBe(true);
    expect(group.has("c")).toBe(false);

    group.add("a", b as unknown as Debugger);
    expect(group.size).toBe(2);
    expect(group.get("a")).toBe(b);
  });

  it("runs callbacks serially in insertion order", async () => {
    const a = fakeDebugger();
    const b = fakeDebugger();
    const group = new DebuggerGroup()
      .add("a", a as unknown as Debugger)
      .add("b", b as unknown as Debugger);

    const order: string[] = [];
    await group.each((_dbg, name) => {
      order.push(name);
    });
    expect(order).toEqual(["a", "b"]);
  });

  it("runs callbacks concurrently across all debuggers", async () => {
    const a = fakeDebugger();
    const b = fakeDebugger();
    const group = new DebuggerGroup()
      .add("a", a as unknown as Debugger)
      .add("b", b as unknown as Debugger);

    const seen: string[] = [];
    await group.parallel((_dbg, name) => {
      seen.push(name);
    });
    expect(seen.sort()).toEqual(["a", "b"]);
  });

  it("terminates every debugger via stopAll", async () => {
    const a = fakeDebugger();
    const b = fakeDebugger();
    const group = new DebuggerGroup()
      .add("a", a as unknown as Debugger)
      .add("b", b as unknown as Debugger);

    await group.stopAll();
    expect(a.terminate).toHaveBeenCalled();
    expect(b.terminate).toHaveBeenCalled();
  });

  it("disconnects every debugger via disconnectAll", async () => {
    const a = fakeDebugger();
    const b = fakeDebugger();
    const group = new DebuggerGroup()
      .add("a", a as unknown as Debugger)
      .add("b", b as unknown as Debugger);

    await group.disconnectAll({ keepSession: true });
    expect(a.disconnect).toHaveBeenCalledWith({ keepSession: true });
    expect(b.disconnect).toHaveBeenCalledWith({ keepSession: true });
  });
});
