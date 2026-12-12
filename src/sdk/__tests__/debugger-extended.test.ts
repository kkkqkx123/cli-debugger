/**
 * Debugger extended-capability, stepping, watch-poll and session-stop tests
 *
 * Complements debugger.test.ts by covering the protocol capability
 * negotiation branches (UnsupportedCommand errors), the deprecated dual
 * signatures, step commands, the thread-id resolution fallback, the watch
 * poll bodies, the session stop paths and the perf facade accessor.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Debugger } from "../debugger.js";
import type { DebugConfig } from "../../types/config.js";

const { MockSessionManager, state } = vi.hoisted(() => {
  function makeClient(): Record<string, ReturnType<typeof vi.fn>> {
    return {
      connect: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      isConnected: vi.fn().mockReturnValue(true),
      protocolName: vi.fn().mockReturnValue("mock"),
      supportedLanguages: vi.fn().mockReturnValue([]),
      threads: vi.fn().mockResolvedValue([
        { id: "thread-1", name: "main", state: "RUNNING", status: "running", isSuspended: false, isDaemon: false, priority: 5, createdAt: new Date() },
      ]),
      stack: vi.fn().mockResolvedValue([
        { id: "frame-1", method: "App.main", location: "App.java", line: 42, isNative: false },
      ]),
      threadState: vi.fn().mockResolvedValue("RUNNING"),
      suspend: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn().mockResolvedValue(undefined),
      stepInto: vi.fn().mockResolvedValue(undefined),
      stepOver: vi.fn().mockResolvedValue(undefined),
      stepOut: vi.fn().mockResolvedValue(undefined),
      setBreakpoint: vi.fn().mockResolvedValue("bp-1"),
      removeBreakpoint: vi.fn().mockResolvedValue(undefined),
      clearBreakpoints: vi.fn().mockResolvedValue(undefined),
      breakpoints: vi.fn().mockResolvedValue([
        { id: "bp-1", location: "App.java:42", enabled: true, hitCount: 0 },
      ]),
      locals: vi.fn().mockResolvedValue([
        { name: "count", type: "int", value: 42, isPrimitive: true, isNull: false },
      ]),
      fields: vi.fn().mockResolvedValue([]),
      setField: vi.fn().mockResolvedValue(undefined),
      waitForEvent: vi.fn().mockResolvedValue(null),
      eval: vi.fn().mockResolvedValue({ value: 4, type: "int" }),
      expandVariable: vi.fn().mockResolvedValue([{ name: "x", value: "1", type: "int" }]),
      getTypeInfo: vi.fn().mockResolvedValue({ name: "Foo", fields: [] }),
      getSymbol: vi.fn().mockResolvedValue({ symbol: "App.main" }),
      getTargetMetadata: vi.fn().mockResolvedValue({ target: "mock" }),
      getThreadBatchInfo: vi.fn().mockResolvedValue({ threads: [] }),
      enableBreakpoint: vi.fn().mockResolvedValue(undefined),
      disableBreakpoint: vi.fn().mockResolvedValue(undefined),
      supportsFeature: vi.fn().mockReturnValue(true),
    };
  }

  const state: {
    client: Record<string, ReturnType<typeof vi.fn>> | null;
    activeThread: string | null;
  } = { client: null, activeThread: "thread-1" };

  class Mgr {
    createSession = vi.fn(async () => {
      state.client = makeClient();
      return "session-1";
    });
    getSession = vi.fn(() => (state.client === null ? undefined : { client: state.client }));
    getCurrentClient = vi.fn(() => state.client ?? undefined);
    getCurrentSessionInfo = vi.fn(() => ({
      id: "session-1",
      protocol: "jdwp",
      target: "127.0.0.1:5005",
    }));
    getCurrentSessionId = vi.fn(() => "session-1");
    getActiveThread = vi.fn(() => state.activeThread ?? undefined);
    getActiveFrameIndex = vi.fn(() => 0);
    setActiveThread = vi.fn();
    setActiveFrameIndex = vi.fn();
    closeSession = vi.fn(async () => {
      state.client = null;
    });
    removeSession = vi.fn(() => {
      state.client = null;
      return true;
    });
    closeAllSessions = vi.fn(async () => {
      state.client = null;
    });
    clearClientFactory = vi.fn();
    setClientFactory = vi.fn();
  }

  return { MockSessionManager: Mgr, state };
});

vi.mock("../../session/manager.js", () => ({
  SessionManager: MockSessionManager,
}));

type ManagerAccess = {
  setActiveThread: ReturnType<typeof vi.fn>;
  closeSession?: ReturnType<typeof vi.fn>;
  removeSession: ReturnType<typeof vi.fn>;
  getCurrentSessionId: ReturnType<typeof vi.fn>;
};

function managerOf(dbg: Debugger): ManagerAccess {
  return (dbg as unknown as { manager: ManagerAccess }).manager;
}

async function connected(): Promise<Debugger> {
  const dbg = new Debugger({ protocol: "jdwp", host: "127.0.0.1", port: 5005, timeout: 30000 });
  await dbg.connect();
  return dbg;
}

describe("Debugger extended capabilities", () => {
  let dbg: Debugger;
  let config: DebugConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    state.activeThread = "thread-1";
    config = { protocol: "jdwp", host: "127.0.0.1", port: 5005, timeout: 30000 };
  });

  afterEach(async () => {
    if (dbg && dbg.isConnected) {
      await dbg.disconnect().catch(() => {});
    }
  });

  describe("unsupported capability errors", () => {
    it("rejects evaluate when the protocol lacks eval", async () => {
      dbg = await connected();
      delete state.client!["eval"];
      await expect(dbg.evaluate("2 + 2")).rejects.toMatchObject({
        code: "debugger.unsupported_command",
        type: "command",
      });
    });

    it("rejects expand when the protocol lacks expandVariable", async () => {
      dbg = await connected();
      delete state.client!["expandVariable"];
      await expect(dbg.expand("obj-1")).rejects.toMatchObject({
        code: "debugger.unsupported_command",
      });
    });

    it("rejects getTypeInfo when unsupported", async () => {
      dbg = await connected();
      delete state.client!["getTypeInfo"];
      await expect(dbg.getTypeInfo("Foo")).rejects.toMatchObject({
        code: "debugger.unsupported_command",
      });
    });

    it("rejects getSymbol when unsupported", async () => {
      dbg = await connected();
      delete state.client!["getSymbol"];
      await expect(dbg.getSymbol()).rejects.toMatchObject({
        code: "debugger.unsupported_command",
      });
    });

    it("rejects enableBreakpoint when neither client nor manager supports it", async () => {
      dbg = await connected();
      delete state.client!["enableBreakpoint"];
      await expect(dbg.enableBreakpoint("bp-1")).rejects.toMatchObject({
        code: "debugger.unsupported_command",
      });
    });

    it("rejects disableBreakpoint when neither client nor manager supports it", async () => {
      dbg = await connected();
      delete state.client!["disableBreakpoint"];
      await expect(dbg.disableBreakpoint("bp-1")).rejects.toMatchObject({
        code: "debugger.unsupported_command",
      });
    });
  });

  describe("extended client forwarding", () => {
    it("expands an object handle with the requested depth", async () => {
      dbg = await connected();
      const vars = await dbg.expand("obj-1", 2);
      expect(vars).toHaveLength(1);
      expect(state.client!["expandVariable"]).toHaveBeenCalledWith("obj-1", 2);
    });

    it("supports the options form and deprecated positional form of getTypeInfo", async () => {
      dbg = await connected();
      await dbg.getTypeInfo("Foo", { includeFields: true, includeTemplateArgs: true });
      expect(state.client!["getTypeInfo"]).toHaveBeenLastCalledWith("Foo", true, true);

      await dbg.getTypeInfo("Foo", false, true);
      expect(state.client!["getTypeInfo"]).toHaveBeenLastCalledWith("Foo", false, true);
    });

    it("supports the options form and deprecated positional form of getSymbol", async () => {
      dbg = await connected();
      await dbg.getSymbol({ threadId: "t9", frameIndex: 2, symbolName: "main", fuzzyMatch: true });
      expect(state.client!["getSymbol"]).toHaveBeenLastCalledWith("t9", 2, "main", true);

      await dbg.getSymbol("t8", 1, "run", false);
      expect(state.client!["getSymbol"]).toHaveBeenLastCalledWith("t8", 1, "run", false);
    });

    it("forwards getTargetMetadata and getThreadBatchInfo", async () => {
      dbg = await connected();
      expect(await dbg.getTargetMetadata()).toEqual({ target: "mock" });
      expect(await dbg.getThreadBatchInfo("thread-1")).toEqual({ threads: [] });
      expect(state.client!["getTargetMetadata"]).toHaveBeenCalledTimes(1);
      expect(state.client!["getThreadBatchInfo"]).toHaveBeenCalledWith("thread-1");
    });
  });

  describe("step commands", () => {
    it("returns an auto context for stepInto/stepOver/stepOut", async () => {
      dbg = new Debugger(config);
      await dbg.connect();
      for (const step of ["stepInto", "stepOver", "stepOut"] as const) {
        const ctx = await dbg[step]();
        expect(ctx.threads).toHaveLength(1);
        expect(ctx.stack).toHaveLength(1);
        expect(ctx.locals).toHaveLength(1);
        expect(state.client![step]).toHaveBeenCalled();
        state.client![step]!.mockClear();
      }
    });
  });

  describe("thread id resolution fallback", () => {
    it("falls back to the first thread when no thread is active", async () => {
      state.activeThread = null;
      dbg = await connected();
      await dbg.locals();
      expect(state.client!["locals"]).toHaveBeenCalledWith("thread-1", 0);
      expect(managerOf(dbg).setActiveThread).toHaveBeenCalledWith("thread-1");
    });

    it("rejects when the target reports no threads", async () => {
      state.activeThread = null;
      dbg = await connected();
      state.client!["threads"]!.mockResolvedValue([]);
      await expect(dbg.locals()).rejects.toThrow("No threads available");
    });
  });

  describe("watch poll bodies", () => {
    it("invokes the callback when a variable value changes", async () => {
      dbg = await connected();
      state.client!["locals"]!
        .mockResolvedValueOnce([{ name: "count", type: "int", value: 1, isPrimitive: true, isNull: false }])
        .mockResolvedValue([{ name: "count", type: "int", value: 2, isPrimitive: true, isNull: false }]);
      const callback = vi.fn();
      const watch = await dbg.watchVariable("count", callback, { intervalMs: 20, timeoutMs: 2000 });
      await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(2), { timeout: 1500 });
      expect(callback).toHaveBeenNthCalledWith(2, 2, 1);
      watch.cancel();
    });

    it("skips polling when no thread is active", async () => {
      state.activeThread = null;
      dbg = await connected();
      const callback = vi.fn();
      const watch = await dbg.watchVariable("count", callback, { intervalMs: 15, timeoutMs: 120 });
      await new Promise((resolve) => setTimeout(resolve, 180));
      expect(callback).not.toHaveBeenCalled();
      expect(watch.active).toBe(false);
    });

    it("skips the callback when the variable is absent", async () => {
      dbg = await connected();
      const callback = vi.fn();
      const watch = await dbg.watchVariable("missing", callback, { intervalMs: 15, timeoutMs: 120 });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(callback).not.toHaveBeenCalled();
      watch.cancel();
    });

    it("survives poll errors and keeps the watch active", async () => {
      dbg = await connected();
      state.client!["locals"]!.mockRejectedValue(new Error("transient"));
      const callback = vi.fn();
      const watch = await dbg.watchVariable("count", callback, { intervalMs: 15, timeoutMs: 600 });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(watch.active).toBe(true);
      expect(callback).not.toHaveBeenCalled();
      watch.cancel();
    });

    it("invokes the expression callback when the evaluated value changes", async () => {
      dbg = await connected();
      state.client!["eval"]!
        .mockResolvedValueOnce({ value: 1, type: "int" })
        .mockResolvedValue({ value: 2, type: "int" });
      const callback = vi.fn();
      const watch = await dbg.watchExpression("counter", callback, { intervalMs: 20, timeoutMs: 2000 });
      await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(2), { timeout: 1500 });
      watch.cancel();
    });

    it("rejects watchExpression when the protocol cannot evaluate", async () => {
      dbg = await connected();
      delete state.client!["eval"];
      await expect(dbg.watchExpression("x", vi.fn())).rejects.toMatchObject({
        code: "debugger.unsupported_command",
      });
    });

    it("auto-expires the watch after the configured timeout", async () => {
      dbg = await connected();
      const watch = await dbg.watchVariable("count", vi.fn(), { intervalMs: 10, timeoutMs: 50 });
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(watch.active).toBe(false);
    });
  });

  describe("session stop", () => {
    it("closes the session via manager.closeSession when available", async () => {
      dbg = await connected();
      await dbg.stop();
      expect(managerOf(dbg).closeSession).toHaveBeenCalledWith("session-1");
    });

    it("falls back to manager.removeSession when closeSession is missing", async () => {
      dbg = await connected();
      const mgr = managerOf(dbg);
      delete mgr.closeSession;
      await dbg.stop();
      expect(mgr.removeSession).toHaveBeenCalledWith("session-1");
    });

    it("marks the debugger disconnected when no session remains", async () => {
      dbg = await connected();
      managerOf(dbg).getCurrentSessionId.mockReturnValue(undefined);
      await dbg.stop();
      expect(dbg.isConnected).toBe(false);
      expect(dbg.getState()).toBe("disconnected");
    });
  });

  describe("perf facade", () => {
    it("reuses a single PerfClient instance across calls", async () => {
      dbg = new Debugger(config);
      await dbg.connect();
      const perf1 = await dbg.perfAsync();
      const perf2 = await dbg.perfAsync();
      expect(perf1).toBe(perf2);
    });
  });
});
