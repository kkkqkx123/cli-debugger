/**
 * Tests for Debugger protocol metadata forwarding and variable/frame
 * inspection helpers (version, capabilities, threadState, setField and
 * configurable source context rendering).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Debugger } from "../debugger.js";

const { MockSessionManager, state } = vi.hoisted(() => {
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

describe("protocol metadata", () => {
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
});

describe("inspection helpers", () => {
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

  it("forwards threadState with the active thread", async () => {
    const instance = await connect();
    dbg = instance;
    const client = state.client as Record<string, ReturnType<typeof vi.fn>>;

    const st = await instance.threadState();
    expect(st).toBe("RUNNING");
    expect(client["threadState"]).toHaveBeenCalledWith("thread-1");
  });

  it("forwards setField to the protocol client", async () => {
    const instance = await connect();
    dbg = instance;
    const client = state.client as Record<string, ReturnType<typeof vi.fn>>;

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
