/**
 * Tests for the headless debug loop (waitForStop, output, launch lifecycle,
 * recursive variable inspection and breakpoint hit counts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Debugger } from "../debugger.js";
import { normalizeAttachConfig, normalizeLaunchConfig } from "../launch.js";
import { OutputCollector } from "../output.js";
import type { DebugEvent } from "../../types/debug.js";

const { MockSessionManager, state, targetMock, launchManagedTargetMock } = vi.hoisted(() => {
  function makeClient(): Record<string, unknown> {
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
      eval: vi.fn().mockResolvedValue({ value: 1, type: "int" }),
      expandVariable: vi.fn().mockResolvedValue([]),
      getTypeInfo: vi.fn().mockResolvedValue({ name: "Foo", byteSize: 8, fields: [] }),
      supportsFeature: vi.fn().mockReturnValue(true),
      waitForEvent: vi.fn().mockResolvedValue(null),
    };
  }

  const state: { client: Record<string, unknown> | null } = { client: null };

  class Mgr {
    createSession = vi.fn(async () => {
      state.client = makeClient();
      return "session-1";
    });
    getSession = vi.fn(() =>
      state.client === null ? undefined : { client: state.client },
    );
    getCurrentClient = vi.fn(() => state.client ?? undefined);
    getCurrentSessionInfo = vi.fn(() => ({
      id: "session-1",
      protocol: "mock",
      target: "127.0.0.1:5005",
      status: "running",
      createdAt: new Date(),
    }));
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

  const targetMock = {
    managed: true,
    stop: vi.fn(async () => undefined),
    drainOutput: vi.fn(() => [] as Array<{ text: string; stream: "stdout" | "stderr" }>),
  };
  const launchManagedTargetMock = vi.fn(async () => targetMock);

  return {
    MockSessionManager: Mgr,
    state,
    targetMock,
    launchManagedTargetMock,
  };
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
    threadId: "thread-1",
    location: "app.py:42",
    timestamp: new Date(),
    ...overrides,
  };
}

function outputEvent(text: string, stream: "stdout" | "stderr" = "stdout"): DebugEvent {
  return {
    type: "output",
    threadId: "",
    location: "output",
    timestamp: new Date(),
    data: [text],
    stream,
  };
}

describe("headless debug loop", () => {
  let dbg: Debugger | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    state.client = null;
    targetMock.drainOutput.mockReturnValue([]);
  });

  afterEach(async () => {
    if (dbg !== undefined && dbg.isConnected) {
      await dbg.disconnect().catch(() => {});
    }
    dbg = undefined;
  });

  async function connect(): Promise<Debugger> {
    const instance = new Debugger({
      protocol: "jdwp",
      host: "127.0.0.1",
      port: 5005,
      timeout: 30000,
    });
    await instance.connect();
    dbg = instance;
    return instance;
  }

  describe("waitForStop", () => {
    it("resolves on a stop event published after the call", async () => {
      const instance = await connect();
      const waiting = instance.waitForStop({ timeout: 1000 });
      instance.events.publish(stopEvent());
      const event = await waiting;
      expect(event?.type).toBe("breakpoint");
      expect(event?.location).toBe("app.py:42");
    });

    it("returns null on timeout", async () => {
      const instance = await connect();
      const event = await instance.waitForStop({ timeout: 20 });
      expect(event).toBeNull();
    });

    it("returns the most recent stop immediately with since: all", async () => {
      const instance = await connect();
      instance.events.publish(stopEvent({ type: "exception" }));
      const event = await instance.waitForStop({ since: "all" });
      expect(event?.type).toBe("exception");
    });

    it("throws when not connected", async () => {
      const instance = new Debugger({ protocol: "jdwp" });
      await expect(instance.waitForStop()).rejects.toThrow(/No active debug session/);
    });
  });

  describe("state synchronization", () => {
    it("tracks running and paused state from protocol events", async () => {
      const instance = await connect();
      await instance.continue();
      expect(instance.getState()).toBe("running");

      instance.events.publish(stopEvent({ threadId: "thread-9" }));
      expect(instance.getState()).toBe("paused");
      expect(
        (instance as unknown as { manager: { setActiveThread: ReturnType<typeof vi.fn> } })
          .manager.setActiveThread,
      ).toHaveBeenCalledWith("thread-9");
    });
  });

  describe("output collection", () => {
    it("collects and drains protocol output events", async () => {
      const instance = await connect();
      instance.events.publish(outputEvent("hello", "stderr"));

      const lines = instance.output();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ text: "hello", stream: "stderr" });

      expect(instance.drainOutput()).toHaveLength(1);
      expect(instance.output()).toHaveLength(0);
    });

    it("collects managed target output", async () => {
      targetMock.drainOutput.mockReturnValue([{ text: "target out", stream: "stdout" }]);
      const instance = await Debugger.launch({ program: "app.py" });
      dbg = instance;

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(instance.output().some((line) => line.text === "target out")).toBe(true);
    });

    it("deduplicates the same line reported by target and protocol", () => {
      const collector = new OutputCollector();
      const now = new Date();
      collector.push("shared", "stdout", now, "target");
      collector.pushEvent({ ...outputEvent("shared"), timestamp: now });
      expect(collector.size).toBe(1);

      collector.push("twice", "stdout", now);
      collector.push("twice", "stdout", now);
      expect(collector.size).toBe(3);
    });
  });

  describe("variable inspection", () => {
    it("expands variables when a depth is requested", async () => {
      const instance = await connect();
      const client = state.client as Record<string, ReturnType<typeof vi.fn>>;
      client["locals"]!.mockResolvedValue([
        {
          name: "obj",
          type: "Foo",
          value: "<obj>",
          isPrimitive: false,
          isNull: false,
          objectId: "obj-1",
        },
      ]);
      client["expandVariable"]!.mockResolvedValue([
        { name: "x", type: "int", value: 1, isPrimitive: true, isNull: false },
      ]);

      const detail = await instance.inspect("obj", { depth: 2 });
      expect(client["expandVariable"]).toHaveBeenCalledWith("obj-1", 2);
      expect(detail?.children).toHaveLength(1);
    });
  });

  describe("breakpoints", () => {
    it("passes hitCount to the protocol client", async () => {
      const instance = await connect();
      await instance.breakpoint("app.py:10", { condition: "i > 5", hitCount: 3 });
      expect(state.client!["setBreakpoint"]).toHaveBeenCalledWith(
        "app.py:10",
        "i > 5",
        undefined,
        3,
      );
    });
  });

  describe("launch configuration", () => {
    it("detects protocols and fills protocol defaults", () => {
      const java = normalizeLaunchConfig({ program: "App.jar" });
      expect(java.protocol).toBe("jdwp");
      expect(java.port).toBe(5005);
      expect(java["launch"]).toBe(true);

      const python = normalizeLaunchConfig({ program: "script.py" });
      expect(python.protocol).toBe("py-debug");
      expect(python.port).toBe(5678);

      const native = normalizeLaunchConfig({ program: "./app" });
      expect(native.protocol).toBe("lldb");
      expect(native["target"]).toBe("./app");
    });

    it("normalizes LLDB pid attach and rejects unsupported pid attach", () => {
      const attach = normalizeAttachConfig({ protocol: "lldb", pid: 123, target: "./app" });
      expect(attach["launch"]).toBe(false);
      expect(attach["attachPid"]).toBe(123);

      expect(() => normalizeAttachConfig({ protocol: "jdwp", pid: 1 })).toThrow(
        /only supported by lldb/,
      );
      expect(() => normalizeAttachConfig({ protocol: "lldb", pid: 1 })).toThrow(
        /requires a 'target'/,
      );
    });
  });

  describe("lifecycle", () => {
    it("launches and terminates a managed target", async () => {
      const instance = await Debugger.launch({ program: "app.py" });
      dbg = instance;
      expect(instance.isConnected).toBe(true);
      expect(launchManagedTargetMock).toHaveBeenCalled();

      await instance.terminate();
      expect(targetMock.stop).toHaveBeenCalled();
    });

    it("closes sessions in non-daemon keepSession mode", async () => {
      const instance = await connect();
      const manager = (instance as unknown as {
        manager: {
          closeAllSessions: ReturnType<typeof vi.fn>;
          clearSessions: ReturnType<typeof vi.fn>;
        };
      }).manager;

      await instance.disconnect({ keepSession: true });
      expect(manager.closeAllSessions).toHaveBeenCalled();
      expect(manager.clearSessions).not.toHaveBeenCalled();
    });
  });
});