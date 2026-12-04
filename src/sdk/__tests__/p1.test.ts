/**
 * Tests for SDK P1 capabilities: daemon-unified wait, session management,
 * protocol metadata, inspection helpers and daemon-hosted launch.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Debugger } from "../debugger.js";
import { DaemonClient } from "../../daemon/index.js";
import type { DebugEvent } from "../../types/debug.js";

const { MockSessionManager, state, launchManagedTargetMock } = vi.hoisted(() => {
  function makeClient(): Record<string, ReturnType<typeof vi.fn>> {
    return {
      connect: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      isConnected: vi.fn().mockReturnValue(true),
      version: vi.fn().mockResolvedValue({
        protocolVersion: "1.0",
        runtimeVersion: "17",
        runtimeName: "mock",
        description: "mock runtime",
      }),
      capabilities: vi.fn().mockResolvedValue({
        supportsVersion: true,
        supportsThreads: true,
        supportsStack: true,
        supportsLocals: true,
        supportsBreakpoints: true,
        supportsSuspend: true,
        supportsResume: true,
        supportsStep: true,
        supportsCont: true,
        supportsNext: true,
        supportsFinish: true,
        supportsEvents: true,
        supportsWatchMode: false,
        supportsStreaming: false,
      }),
      protocolName: vi.fn().mockReturnValue("mock"),
      supportedLanguages: vi.fn().mockReturnValue([]),
      threads: vi.fn().mockResolvedValue([]),
      stack: vi.fn().mockResolvedValue([]),
      threadState: vi.fn().mockResolvedValue("RUNNING"),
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
      eval: vi.fn().mockResolvedValue({ value: 1, type: "int" }),
      expandVariable: vi.fn().mockResolvedValue([]),
      getTypeInfo: vi.fn().mockResolvedValue({ name: "Foo", byteSize: 8, fields: [] }),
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
    enableBreakpoint = vi.fn(async () => {});
    disableBreakpoint = vi.fn(async () => {});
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

describe("SDK P1", () => {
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

  describe("daemon-unified waitForStop", () => {
    it("uses daemon.awaitStop and syncs stopped state", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.awaitStop.mockResolvedValue({ seq: 9, event: stopEvent() });
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

      const event = await instance.waitForStop({ since: "all" });

      expect(daemon.awaitStop).toHaveBeenCalled();
      expect(event?.type).toBe("breakpoint");
      expect(instance.getState()).toBe("paused");
    });

    it("returns null when daemon await times out", async () => {
      const instance = await connect();
      dbg = instance;
      const daemon = fakeDaemon();
      daemon.awaitStop.mockResolvedValue(null);
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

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
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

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
        acturedThreadId: undefined,
        activeFrameIndex: 0,
        capabilities: { output: true, launch: true, hitCount: true, drainEvents: false, eventMode: "poll" },
      });
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

      await instance.switchSession("s2");
      expect(daemon.request).toHaveBeenCalledWith("attach", { sessionId: "s2" }, "s2");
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
      (instance as unknown as { _daemon: unknown })._daemon = daemon;

      await instance.stop("s2");
      expect(daemon.request).toHaveBeenCalledWith("stop", {}, "s2");
    });
  });

  describe("protocol metadata and inspection", () => {
    it("forwards version and protocol capabilities", async () => {
      const instance = await connect();
      dbg = instance;
      const version = await instance.version();
      expect(version.runtimeName).toBe("mock");
      const caps = await instance.protocolCapabilities();
      expect(caps.supportsThreads).toBe(true);
      const alias = await instance.getCapabilities();
      expect(alias.supportsStack).toBe(true);
    });

    it("forwards threadState and setField", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;

      const st = await instance.threadState();
      expect(st).toBe("RUNNING");
      expect(client["threadState"]).toHaveBeenCalledWith("thread-1");

      await instance.setField("obj-1", "field-x", 42);
      expect(client["setField"]).toHaveBeenCalledWith("obj-1", "field-x", 42);
    });

    it("applies configurable source context lines to auto context", async () => {
      const filePath = join(tmpdir(), `sdk-ctx-${Date.now()}.txt`);
      await writeFile(
        filePath,
        Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n"),
        "utf8",
      );
      try {
        const instance = await connect();
        dbg = instance;
        const client = state.client as Record<string, ReturnType<typeof vi.fn>>;
        client["threads"]!.mockResolvedValue([
          {
            id: "thread-1",
            name: "main",
            state: "RUNNING",
            status: "running",
            isSuspended: false,
            isDaemon: false,
            priority: 5,
            createdAt: new Date(),
          },
        ]);
        client["stack"]!.mockResolvedValue([
          { id: "f1", location: filePath, method: "m", line: 3, isNative: false },
        ]);
        client["locals"]!.mockResolvedValue([]);

        instance.setSourceContextLines(1);
        expect(instance.sourceContextLines).toBe(1);
        const ctx = await instance.continue();
        expect(ctx.sourceContext?.length).toBe(2);
      } finally {
        await rm(filePath, { force: true });
      }
    });
  });

  describe("execution helpers", () => {
    it("continueTo sets a temporary breakpoint, waits and removes it", async () => {
      const instance = await connect();
      dbg = instance;
      const pending = instance.continueTo("app.py:7", { timeout: 1000 });
      setTimeout(() => instance.events.publish(stopEvent()), 20);
      const event = await pending;
      expect(event?.location).toBe("app.py:7");
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;
      expect(client["removeBreakpoint"]).toHaveBeenCalledWith("bp-1");
    });

    it("breakOnException sets an exception breakpoint", async () => {
      const instance = await connect();
      dbg = instance;
      await instance.breakOnException("*", { condition: "type == 'X'" });
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;
      expect(client["setBreakpoint"]).toHaveBeenCalledWith(
        "*",
        "type == 'X'",
        "exception",
        undefined,
      );
    });
  });

  describe("enable/disable fallback", () => {
    it("falls back to manager simulation when the protocol lacks enable/disable", async () => {
      const instance = await connect();
      dbg = instance;
      const client = state.client as Record<string, unknown>;
      delete client["enableBreakpoint"];
      delete client["disableBreakpoint"];

      await instance.disableBreakpoint("bp-1");
      await instance.enableBreakpoint("bp-1");

      const manager = (instance as unknown as {
        manager: {
          disableBreakpoint: ReturnType<typeof vi.fn>;
          enableBreakpoint: ReturnType<typeof vi.fn>;
        };
      }).manager;
      expect(manager.disableBreakpoint).toHaveBeenCalledWith("bp-1");
      expect(manager.enableBreakpoint).toHaveBeenCalledWith("bp-1");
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
