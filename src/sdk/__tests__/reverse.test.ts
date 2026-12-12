/**
 * Tests for SDK reverse debugging capability negotiation
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Debugger } from "../debugger.js";
import type { DebugConfig } from "../../types/config.js";

const { MockSessionManager, setClientOverrides } = vi.hoisted(() => {
  let overrides: Record<string, unknown> = {};
  class Mgr {
    getSession = vi.fn().mockReturnValue({ client: this.createClient() });
    getCurrentClient = vi.fn(() => this.createClient());
    getCurrentSessionInfo = vi.fn().mockReturnValue({
      id: "session-1",
      protocol: "jdwp",
      target: "127.0.0.1:5005",
    });
    getActiveThread = vi.fn().mockReturnValue("thread-1");
    getActiveFrameIndex = vi.fn().mockReturnValue(0);
    setActiveThread = vi.fn();
    setActiveFrameIndex = vi.fn();
    closeAllSessions = vi.fn().mockResolvedValue(undefined);
    createSession = vi.fn().mockResolvedValue("session-1");

    private createClient() {
      return {
        connect: vi.fn(),
        close: vi.fn(),
        isConnected: vi.fn().mockReturnValue(true),
        version: vi.fn(),
        capabilities: vi.fn(),
        protocolName: vi.fn().mockReturnValue("mock"),
        supportedLanguages: vi.fn().mockReturnValue([]),
        threads: vi.fn().mockResolvedValue([
          {
            id: "thread-1",
            name: "main",
            state: "PAUSED",
            status: "paused",
            isSuspended: true,
            isDaemon: false,
            priority: 5,
            createdAt: new Date(),
          },
        ]),
        stack: vi.fn().mockResolvedValue([
          { id: "frame-1", method: "App.main", location: "App.java", line: 42, isNative: false },
        ]),
        threadState: vi.fn().mockResolvedValue("PAUSED"),
        suspend: vi.fn(),
        resume: vi.fn().mockResolvedValue(undefined),
        stepInto: vi.fn(),
        stepOver: vi.fn(),
        stepOut: vi.fn(),
        setBreakpoint: vi.fn().mockResolvedValue("bp-1"),
        removeBreakpoint: vi.fn(),
        clearBreakpoints: vi.fn(),
        breakpoints: vi.fn().mockResolvedValue([]),
        locals: vi.fn().mockResolvedValue([]),
        fields: vi.fn(),
        setField: vi.fn(),
        waitForEvent: vi.fn().mockResolvedValue(null),
        eval: vi.fn().mockResolvedValue({ value: 4, type: "int" }),
        supportsFeature: vi.fn().mockReturnValue(false),
        ...overrides,
      } as any;
    }
  }
  return {
    MockSessionManager: Mgr,
    setClientOverrides: (o: Record<string, unknown>) => {
      overrides = o;
    },
  };
});

vi.mock("../../session/manager.js", () => ({
  SessionManager: MockSessionManager,
}));

const baseConfig: DebugConfig = {
  protocol: "jdwp",
  host: "127.0.0.1",
  port: 5005,
} as DebugConfig;

async function connectWith(overrides: Record<string, unknown>): Promise<Debugger> {
  setClientOverrides(overrides);
  const dbg = new Debugger(baseConfig);
  await dbg.connect();
  return dbg;
}

describe("Debugger reverse debugging", () => {
  let dbg: Debugger | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (dbg && dbg.isConnected) {
      await dbg.disconnect().catch(() => {});
    }
    dbg = undefined;
  });

  it("detects reverse support via supportsFeature", async () => {
    dbg = await connectWith({
      supportsFeature: vi.fn().mockReturnValue(true),
      reverseContinue: vi.fn().mockResolvedValue(undefined),
      stepBack: vi.fn().mockResolvedValue(undefined),
    });
    expect(dbg.supportsReverseDebugging()).toBe(true);
  });

  it("detects reverse support via method fallback without supportsFeature", async () => {
    dbg = await connectWith({
      supportsFeature: undefined,
      stepBack: vi.fn().mockResolvedValue(undefined),
    });
    expect(dbg.supportsReverseDebugging()).toBe(true);
  });

  it("reports no reverse support when the session lacks the capability", async () => {
    dbg = await connectWith({ supportsFeature: vi.fn().mockReturnValue(false) });
    expect(dbg.supportsReverseDebugging()).toBe(false);
  });

  it("reverseContinue delegates to the extended client and returns auto context", async () => {
    const reverseContinue = vi.fn().mockResolvedValue(undefined);
    dbg = await connectWith({
      supportsFeature: vi.fn().mockReturnValue(true),
      reverseContinue,
    });
    const ctx = await dbg.reverseContinue();
    expect(reverseContinue).toHaveBeenCalledWith("thread-1");
    expect(dbg.getState()).toBe("paused");
    expect(ctx).toBeDefined();
  });

  it("stepBack delegates to the extended client and returns auto context", async () => {
    const stepBack = vi.fn().mockResolvedValue(undefined);
    dbg = await connectWith({
      supportsFeature: vi.fn().mockReturnValue(true),
      stepBack,
    });
    const ctx = await dbg.stepBack("thread-1");
    expect(stepBack).toHaveBeenCalledWith("thread-1");
    expect(dbg.getState()).toBe("paused");
    expect(ctx).toBeDefined();
  });

  it("rejects reverseContinue with a stable message when unsupported", async () => {
    dbg = await connectWith({ supportsFeature: vi.fn().mockReturnValue(false) });
    await expect(dbg.reverseContinue()).rejects.toThrow(
      "Reverse debugging is not supported by this session",
    );
  });

  it("rejects stepBack with a stable message when unsupported", async () => {
    dbg = await connectWith({ supportsFeature: vi.fn().mockReturnValue(false) });
    await expect(dbg.stepBack()).rejects.toThrow(
      "Reverse debugging is not supported by this session",
    );
  });
});
