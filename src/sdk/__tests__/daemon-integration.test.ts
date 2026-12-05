/**
 * Tests for Debugger integration with the daemon: unified stop waiting,
 * session listing/switching/stop routing, historical event replay and
 * daemon-hosted target launch.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Debugger } from "../debugger.js";
import { DaemonClient } from "../../daemon/index.js";
import type { DebugEvent } from "../../types/debug.js";

const { MockSessionManager, state, launchManagedTargetMock } = vi.hoisted(() => {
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
      setBreakpoint: vi.fn().mockResolvedValue("bp-1"),
      removeBreakpoint: vi.fn().mockResolvedValue(undefined),
      clearBreakpoints: vi.fn().mockResolvedValue(undefined),
      breakpoints: vi.fn().mockResolvedValue([]),
      locals: vi.fn().mockResolvedValue([]),
      fields: vi.fn().mockResolvedValue([]),
      setField: vi.fn().mockResolvedValue(undefined),
      eval: vi.fn().mockResolvedValue({ value: 1, type: "int" }),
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
    registerSession = vi.fn(() => "session-1");
    setCurrentSession = vi.fn(() => true);
    listSessions = vi.fn(() => [
      { id: "session-1", protocol: "mock", target: "127.0.0.1:5005", status: "running" },
    ]);
    closeSession = vi.fn(async () => {
      state.client = null;
    });
    closeAllSessions = vi.fn(async () => {
      state.client = null;
    });
    clearSessions = vi.fn(() => {
      state.client = null;
    });
    clearClientFactory = vi.fn();
    setClientFactory = vi.fn();
    removeSession = vi.fn(() => true);
  }

  const launchManagedTargetMock = vi.fn(async () => ({
    managed: true,
    stop: vi.fn(async () => undefined),
    drainOutput: vi.fn(() => []),
  }));

  return { MockSessionManager: Mgr, state, launchManagedTargetMock };
});

vi.mock("../../session/manager.js", () => ({
  SessionManager: MockSessionManager,
}));

vi.mock("../launch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../launch.js")>();
  return { ...actual, launchManagedTarget: launchManagedTargetMock };
});

function stopEvent(overrides: Partial<DebugEvent> = {}): DebugEvent {
  return {
    type: "breakpoint",
    threadId: "thread-2",
    location: "app.py:7",
    timestamp: new Date(),
    ...overrides,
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

function attachDaemon(instance: Debugger, daemon: ReturnType<typeof fakeDaemon>): void {
  (instance as unknown as { _daemon: unknown })._daemon = daemon;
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

describe("daemon integration", () => {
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

  describe("unified stop waiting", () => {
    it("uses daemon.awaitStop and syncs stopped state", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.awaitStop.mockResolvedValue({ seq: 9, event: stopEvent() });
      attachDaemon(instance, daemon);

      const event = await instance.waitForStop({ since: "all" });

      expect(daemon.awaitStop).toHaveBeenCalled();
      expect(event?.type).toBe("breakpoint");
      expect(instance.getState()).toBe("paused");
    });

    it("returns null when the daemon await times out", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.awaitStop.mockResolvedValue(null);
      attachDaemon(instance, daemon);

      const event = await instance.waitForStop({ timeout: 20 });
      expect(event).toBeNull();
    });
  });

  describe("session management", () => {
    it("lists daemon sessions via the sessions command", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.request.mockResolvedValue([
        { id: "s1", protocol: "jdwp", target: "h:1", status: "running" },
      ]);
      attachDaemon(instance, daemon);

      const list = await instance.sessions();
      expect(daemon.request).toHaveBeenCalledWith("sessions");
      expect(list).toHaveLength(1);
      expect(list[0]?.id).toBe("s1");
    });

    it("lists local sessions via the manager", async () => {
      const instance = await connect();
      dbg = instance;
      const list = await instance.sessions();
      expect(list[0]?.id).toBe("session-1");
    });

    it("switches daemon session with attach", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.request.mockResolvedValue({
        sessionId: "s2",
        protocol: "jdwp",
        languages: [],
        connected: true,
        activeThreadId: undefined,
        activeFrameIndex: 0,
        capabilities: { output: true, launch: true, hitCount: true, drainEvents: false, eventMode: "poll" },
      });
      attachDaemon(instance, daemon);

      await instance.switchSession("s2");
      expect(daemon.request).toHaveBeenCalledWith("attach", { sessionId: "s2" }, "s2");
      expect(instance.getState()).toBe("running");
      const manager = (instance as unknown as {
        manager: { registerSession: ReturnType<typeof vi.fn> };
      }).manager;
      expect(manager.registerSession).toHaveBeenCalled();
    });

    it("switches local session via setCurrentSession", async () => {
      const instance = await connect();
      dbg = instance;
      await instance.switchSession("session-1");
      const manager = (instance as unknown as {
        manager: { setCurrentSession: ReturnType<typeof vi.fn> };
      }).manager;
      expect(manager.setCurrentSession).toHaveBeenCalledWith("session-1");
    });

    it("stops a daemon session through the daemon", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.request.mockResolvedValue({ stopped: "s2" });
      attachDaemon(instance, daemon);

      await instance.stop("s2");
      expect(daemon.request).toHaveBeenCalledWith("stop", {}, "s2");
    });
  });

  describe("event replay", () => {
    it("reads historical events from the daemon", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.events.mockResolvedValue([
        { seq: 1, event: stopEvent({ location: "a.py:1" }) },
        { seq: 2, event: stopEvent({ location: "a.py:2" }) },
      ]);
      attachDaemon(instance, daemon);

      const events = await instance.replayEvents(0);
      expect(daemon.events).toHaveBeenCalledWith(0, "session-1");
      expect(events).toHaveLength(2);
    });

    it("returns an empty list in local mode", async () => {
      const instance = await connect();
      dbg = instance;
      expect(await instance.replayEvents()).toEqual([]);
    });
  });

  describe("daemon-hosted launch", () => {
    it("routes launch through the daemon instead of a local target", async () => {
      const daemon = fakeDaemon();
      const connectSpy = vi
        .spyOn(DaemonClient, "connect")
        .mockResolvedValue(daemon as unknown as DaemonClient);

      const instance = await Debugger.launch({ program: "app.py", daemon: true });
      dbg = instance;

      expect(connectSpy).toHaveBeenCalled();
      expect(instance.isConnected).toBe(true);
      expect(launchManagedTargetMock).not.toHaveBeenCalled();

      await instance.terminate();
      expect(daemon.close).toHaveBeenCalled();
      connectSpy.mockRestore();
    });
  });
});
