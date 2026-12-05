/**
 * Tests for concurrency-sensitive SDK behavior: stop watermark handling,
 * logpoint hit serialization and filtering, and daemon wait options.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Debugger } from "../debugger.js";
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

function stopEvent(location: string): DebugEvent {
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
    latestSeq: vi.fn(),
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

describe("SDK concurrency", () => {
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

  describe("local stop watermark", () => {
    it("matches a stop dispatched between continue() and waitForStop()", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;

      await instance.continue();
      // The stop event lands after continue() resolves but before waitForStop()
      // is called; the watermark captured before the resume must still match it.
      instance.events.publish(stopEvent("app.py:7"));

      const event = await instance.waitForStop({ timeout: 1000 });
      expect(event?.location).toBe("app.py:7");
      expect(client["resume"]).toHaveBeenCalled();
      expect(instance.getState()).toBe("paused");
    });

    it("keeps strict call-time semantics with since: new", async () => {
      const instance = await connect();
      dbg = instance;

      await instance.continue();
      instance.events.publish(stopEvent("app.py:7"));

      const waiting = instance.waitForStop({ timeout: 50, since: "new" });
      instance.events.publish(stopEvent("app.py:20"));
      const event = await waiting;
      expect(event?.location).toBe("app.py:20");
    });
  });

  describe("logpoint concurrency", () => {
    it("does not surface logpoint hits as stops", async () => {
      const instance = await connect();
      dbg = instance;

      await instance.addLogpoint({ location: "app.py:10", message: "i={i}" });

      const waiting = instance.waitForStop({ timeout: 1000 });
      instance.events.publish(stopEvent("app.py:10"));
      instance.events.publish(stopEvent("app.py:20"));

      const event = await waiting;
      expect(event?.location).toBe("app.py:20");
    });

    it("serializes logpoint hits and continues once per location", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;

      await instance.addLogpoint({ location: "app.py:10", message: "a={i}" });
      await instance.addLogpoint({ location: "app.py:10", message: "b={i}" });

      instance.events.publish(stopEvent("app.py:10"));

      await vi.waitFor(
        () => expect(client["resume"]).toHaveBeenCalled(),
        { timeout: 1000 },
      );
      // Give the chained second handler time to run its continue check.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(client["resume"]).toHaveBeenCalledTimes(1);
    });

    it("unregisters the listener when setBreakpoint fails", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;
      client["setBreakpoint"]!.mockRejectedValue(new Error("unsupported"));

      await expect(
        instance.addLogpoint({ location: "app.py:10", message: "i={i}" }),
      ).rejects.toThrow("unsupported");

      expect(instance.events.listenerCount("breakpoint")).toBe(0);
    });
  });

  describe("daemon waitForStop", () => {
    it("passes the captured watermark as an explicit afterSeq", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.latestSeq.mockResolvedValue(7);
      daemon.awaitStop.mockResolvedValue({ seq: 9, event: stopEvent("app.py:7") });
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

      await instance.continue();
      const event = await instance.waitForStop({ timeout: 1000 });

      expect(daemon.latestSeq).toHaveBeenCalled();
      expect(daemon.awaitStop).toHaveBeenCalledTimes(1);
      const args = daemon.awaitStop.mock.calls[0] as unknown[];
      expect(args[2]).toBe(7);
      expect(args[3]).toBe("since");
      expect(event?.location).toBe("app.py:7");
      expect(instance.getState()).toBe("paused");
    });

    it("does not use an afterSeq with strict since: new", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.latestSeq.mockResolvedValue(7);
      daemon.awaitStop.mockResolvedValue(null);
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

      await instance.continue();
      const event = await instance.waitForStop({ timeout: 50, since: "new" });

      const args = daemon.awaitStop.mock.calls[0] as unknown[];
      expect(args[3]).toBe("new");
      expect(args[2]).toBeUndefined();
      expect(event).toBeNull();
    });

    it("forwards the abort signal to the daemon await", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.awaitStop.mockResolvedValue(null);
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

      const controller = new AbortController();
      const event = await instance.waitForStop({ timeout: 1000, signal: controller.signal });

      const args = daemon.awaitStop.mock.calls[0] as unknown[];
      expect(args[4]).toBe(controller.signal);
      expect(event).toBeNull();
    });
  });
});
