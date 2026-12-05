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
    registerSession = vi.fn(() => "session-1");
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
    logpointContinue: vi.fn().mockResolvedValue({ continued: true }),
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

  describe("hardening round 2", () => {
    it("uses strict new semantics when no resume operation preceded", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.awaitStop.mockResolvedValue(null);
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

      // No continue()/resume() ran before this wait, so no watermark is
      // available: the wait must be strict "new" and must not consume the
      // shared server await cursor through an implicit "since".
      const event = await instance.waitForStop({ timeout: 50 });

      const args = daemon.awaitStop.mock.calls[0] as unknown[];
      expect(args[3]).toBe("new");
      expect(args[2]).toBeUndefined();
      expect(event).toBeNull();
    });

    it("does not filter continueTo hits that share a logpoint location", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;
      let published = false;
      client["resume"]!.mockImplementation(async () => {
        if (published) return;
        published = true;
        // The temporary breakpoint (same location as the logpoint) hits
        // right after the resume. Without ignoreLogpoints this hit would be
        // filtered as a logpoint hit and continueTo would time out.
        instance.events.publish(stopEvent("app.py:10"));
      });

      await instance.addLogpoint({ location: "app.py:10", message: "i={i}" });
      const event = await instance.continueTo("app.py:10", { timeout: 1000 });
      expect(event?.location).toBe("app.py:10");
    });

    it("routes logpoint auto-continue through the daemon fold", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;
      const daemon = fakeDaemon();
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

      await instance.addLogpoint({ location: "app.py:10", message: "i={i}" });
      instance.events.publish(stopEvent("app.py:10"));

      await vi.waitFor(
        () => {
          expect(daemon.logpointContinue).toHaveBeenCalled();
          expect(instance.getState()).toBe("running");
        },
        { timeout: 1000 },
      );
      expect(daemon.logpointContinue).toHaveBeenCalledWith("thread-1");
      expect(client["resume"]).not.toHaveBeenCalled();
    });

    it("infers the local switch state from the session's active thread", async () => {
      const instance = await connect();
      dbg = instance;
      const manager = (
        instance as unknown as { manager: Record<string, ReturnType<typeof vi.fn>> }
      ).manager;
      manager["setCurrentSession"] = vi.fn(() => true);
      manager["getClient"] = vi.fn(() => state.client);
      manager["getSession"] = vi.fn(() => ({ client: state.client, activeThreadId: "thread-9" }));

      await instance.switchSession("session-2");
      expect(instance.getState()).toBe("paused");

      manager["getSession"] = vi.fn(() => ({ client: state.client }));
      await instance.switchSession("session-3");
      expect(instance.getState()).toBe("running");
    });

    it("serializes concurrent connect calls", async () => {
      const instance = new Debugger({
        protocol: "jdwp",
        host: "127.0.0.1",
        port: 5005,
        timeout: 30000,
      });
      dbg = instance;

      // Without the lifecycle chain both connects would succeed (the mock
      // manager accepts repeated createSession calls); with it the second
      // runs only after the first finished and observes _connected.
      const results = await Promise.allSettled([
        instance.connect(),
        instance.connect(),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const reason = (rejected[0] as PromiseRejectedResult).reason as Error;
      expect(reason.message).toBe("Already connected");
    });

    it("infers the attached daemon session state from the active thread", async () => {
      const make = async (activeThreadId?: string): Promise<Debugger> => {
        const inst = new Debugger({
          protocol: "jdwp",
          host: "127.0.0.1",
          port: 5005,
          timeout: 30000,
        });
        const daemon = fakeDaemon();
        daemon.request.mockResolvedValue({
          sessionId: "session-9",
          protocol: "mock",
          languages: [],
          connected: true,
          activeThreadId,
          activeFrameIndex: 0,
        });
        vi.spyOn(
          inst as unknown as { useDaemon: () => Promise<Debugger> },
          "useDaemon",
        ).mockResolvedValue(inst);
        (inst as unknown as { _daemon: unknown })._daemon = daemon;
        await inst.attachDaemonSession("session-9");
        return inst;
      };

      const paused = await make("thread-5");
      expect(paused.getState()).toBe("paused");
      await paused.disconnect();
      dbg = undefined;

      const running = await make(undefined);
      expect(running.getState()).toBe("running");
      dbg = running;
    });

    it("runs concurrent disconnect calls serially and idempotently", async () => {
      const instance = await connect();
      dbg = undefined;

      // The second disconnect runs only after the first finished: both
      // resolve cleanly and the state stays consistent.
      await expect(
        Promise.all([instance.disconnect(), instance.disconnect()]),
      ).resolves.toEqual([undefined, undefined]);
      expect(instance.isConnected).toBe(false);
      expect(instance.getState()).toBe("disconnected");
    });
  });
});
