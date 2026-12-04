/**
 * Tests for SDK P2 capabilities: logpoints, hit-count stats, data breakpoints,
 * breakpoint export/import, event replay, multi-target orchestration and the
 * reverse-debugging placeholders.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Debugger } from "../debugger.js";
import { DebuggerGroup } from "../group.js";
import { formatLogpointMessage, extractTemplateTokens } from "../logpoint.js";
import type { DebugEvent } from "../../types/debug.js";

const { MockSessionManager, state } = vi.hoisted(() => {
  function makeClient(): Record<string, ReturnType<typeof vi.fn>> {
    return {
      connect: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      isConnected: vi.fn().mockReturnValue(true),
      version: vi.fn(),
      capabilities: vi.fn(),
      protocolName: vi.fn().mockReturnValue("mock"),
      supportedLanguages: vi.fn().mockReturnValue([]),
      threads: vi.fn().mockResolvedValue([]),
      stack: vi.fn().mockResolvedValue([]),
      threadState: vi.fn(),
      suspend: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn().mockResolvedValue(undefined),
      stepInto: vi.fn().mockResolvedValue(undefined),
      stepOver: vi.fn().mockResolvedValue(undefined),
      stepOut: vi.fn().mockResolvedValue(undefined),
      setBreakpoint: vi.fn().mockResolvedValue("bp-1"),
      removeBreakpoint: vi.fn().mockResolvedValue(undefined),
      clearBreakpoints: vi.fn().mockResolvedValue(undefined),
      breakpoints: vi.fn().mockResolvedValue([]),
      locals: vi.fn().mockResolvedValue([]),
      fields: vi.fn().mockResolvedValue([]),
      setField: vi.fn().mockResolvedValue(undefined),
      eval: vi.fn().mockResolvedValue({ value: 7, type: "int" }),
      expandVariable: vi.fn().mockResolvedValue([]),
      supportsFeature: vi.fn().mockReturnValue(false),
      waitForEvent: vi.fn().mockResolvedValue(null),
    };
  }

  const state: { client: Record<string, ReturnType<typeof vi.fn>> | null } = { client: null };

  class Mgr {
    createSession = vi.fn(async () => {
      state.client = makeClient();
      return "session-1";
    });
    getSession = vi.fn(() =>
      state.client === null ? undefined : { client: state.client },
    );
    getCurrentClient = vi.fn(() => state.client ?? undefined);
    getClient = vi.fn(() => state.client ?? undefined);
    getCurrentSessionInfo = vi.fn(() => ({
      id: "session-1",
      protocol: "mock",
      target: "127.0.0.1:5005",
      status: "running",
      createdAt: new Date(),
    }));
    getCurrentSessionId = vi.fn(() => "session-1");
    getActiveThread = vi.fn(() => "thread-1");
    getActiveFrameIndex = vi.fn(() => 0);
    setActiveThread = vi.fn();
    setActiveFrameIndex = vi.fn();
    closeAllSessions = vi.fn(async () => {
      state.client = null;
    });
    clearSessions = vi.fn(() => {
      state.client = null;
    });
    clearClientFactory = vi.fn();
  }

  return { MockSessionManager: Mgr, state };
});

vi.mock("../../session/manager.js", () => ({
  SessionManager: MockSessionManager,
}));

function breakpointEvent(location: string): DebugEvent {
  return {
    type: "breakpoint",
    threadId: "thread-1",
    location,
    timestamp: new Date(),
  };
}

function fakeDaemon() {
  return {
    awaitStop: vi.fn(),
    request: vi.fn(),
    events: vi.fn(),
    output: vi.fn(),
    close: vi.fn(),
    notifySessionClosed: vi.fn(),
  };
}

async function connect(): Promise<Debugger> {
  const instance = new Debugger({
    protocol: "jdwp",
    host: "127.0.0.1",
    port: 5005,
    timeout: 30000,
  });
  await instance.connect();
  return instance;
}

describe("logpoint formatting", () => {
  it("extracts unique template tokens", () => {
    expect(extractTemplateTokens("i={i}, j={j}, again={i}")).toEqual(["i", "j"]);
    expect(extractTemplateTokens("no tokens")).toEqual([]);
  });

  it("renders placeholders and unescapes braces", () => {
    expect(formatLogpointMessage("i={i}, j={j}", { i: 3, j: "x" })).toBe("i=3, j=x");
    expect(formatLogpointMessage("literal {{brace}}", {})).toBe("literal {brace}");
    expect(formatLogpointMessage("unknown {k}", {})).toBe("unknown {k}");
  });
});

describe("SDK P2", () => {
  let dbg: Debugger | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    state.client = null;
  });

  afterEach(async () => {
    if (dbg !== undefined && dbg.isConnected) {
      await dbg.disconnect().catch(() => {});
    }
    dbg = undefined;
  });

  describe("logpoints", () => {
    it("renders a message, emits output and auto-continues on hit", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;

      const handle = await instance.addLogpoint({
        location: "app.py:10",
        message: "value={i}",
      });
      expect(client["setBreakpoint"]).toHaveBeenCalledWith(
        "app.py:10",
        undefined,
        undefined,
        undefined,
      );

      instance.events.publish(breakpointEvent("app.py:10"));

      await vi.waitFor(
        () => expect(instance.output().some((l) => l.text.includes("value=7"))).toBe(true),
        { timeout: 1000 },
      );
      expect(client["resume"]).toHaveBeenCalled();

      await handle.cancel();
      expect(client["removeBreakpoint"]).toHaveBeenCalledWith("bp-1");
    });
  });

  describe("hit-count stats", () => {
    it("maps breakpoint hit counts", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;
      client["breakpoints"]!.mockResolvedValue([
        { id: "bp-1", location: "a.py:1", enabled: true, hitCount: 5, hitCondition: ">3" },
      ]);

      const stats = await instance.breakpointHitCounts();
      expect(stats).toEqual([
        { id: "bp-1", location: "a.py:1", hitCount: 5, hitCondition: ">3", enabled: true },
      ]);
    });
  });

  describe("data breakpoints", () => {
    it("maps access kinds to protocol breakpoint types", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;

      await instance.dataBreakpoint("this.count", "read");
      expect(client["setBreakpoint"]).toHaveBeenLastCalledWith(
        "this.count",
        undefined,
        "field-access",
        undefined,
      );

      await instance.dataBreakpoint("this.count", "write", { hitCount: 2 });
      expect(client["setBreakpoint"]).toHaveBeenLastCalledWith(
        "this.count",
        undefined,
        "field-modify",
        2,
      );
    });
  });

  describe("breakpoint export/import", () => {
    it("round-trips breakpoints", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;
      client["breakpoints"]!.mockResolvedValue([
        { id: "bp-1", location: "a.py:1", enabled: true, hitCount: 1, condition: "x>0" },
        { id: "bp-2", location: "a.py:2", enabled: false, hitCount: 0 },
      ]);

      const saved = await instance.exportBreakpoints();
      expect(saved).toHaveLength(2);

      await instance.importBreakpoints(saved);
      // Disabled breakpoint is skipped; enabled one is re-set.
      expect(client["setBreakpoint"]).toHaveBeenCalledTimes(1);
      expect(client["setBreakpoint"]).toHaveBeenCalledWith("a.py:1", "x>0", undefined, 1);
    });
  });

  describe("event replay", () => {
    it("reads historical events from the daemon", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.events.mockResolvedValue([
        { seq: 1, event: breakpointEvent("a.py:1") },
        { seq: 2, event: breakpointEvent("a.py:2") },
      ]);
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

      const events = await instance.replayEvents(0);
      expect(daemon.events).toHaveBeenCalledWith(0, "session-1");
      expect(events).toHaveLength(2);
    });

    it("returns [] in local mode", async () => {
      const instance = await connect();
      dbg = instance;
      expect(await instance.replayEvents()).toEqual([]);
    });
  });

  describe("reverse debugging placeholders", () => {
    it("reports unsupported and throws clear errors", async () => {
      const instance = await connect();
      dbg = instance;
      expect(instance.supportsReverseDebugging()).toBe(false);
      await expect(instance.reverseContinue()).rejects.toThrow(/Reverse debugging/);
      await expect(instance.stepBack()).rejects.toThrow(/Reverse debugging/);
    });
  });
});

describe("DebuggerGroup", () => {
  function fakeDebugger() {
    return {
      terminate: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
    };
  }

  it("runs serially, concurrently and stops all", async () => {
    const a = fakeDebugger();
    const b = fakeDebugger();
    const group = new DebuggerGroup()
      .add("a", a as unknown as Debugger)
      .add("b", b as unknown as Debugger);

    expect(group.size).toBe(2);
    expect(group.names()).toEqual(["a", "b"]);

    const order: string[] = [];
    await group.each((_dbg, name) => {
      order.push(name);
    });
    expect(order).toEqual(["a", "b"]);

    const seen: string[] = [];
    await group.parallel((_dbg, name) => {
      seen.push(name);
    });
    expect(seen.sort()).toEqual(["a", "b"]);

    await group.stopAll();
    expect(a.terminate).toHaveBeenCalled();
    expect(b.terminate).toHaveBeenCalled();
  });
});
