/**
 * Tests for Debugger.connect config fallback
 *
 * Verifies that omitting the config argument falls back to
 * resolveDebugConfig() (files + DEBUGGER_* env), while passing an
 * explicit config keeps the previous behavior (no implicit merge).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { Debugger } from "../debugger.js";

const { resolveDebugConfigMock, MockSessionManager } = vi.hoisted(() => {
  const resolveMock = vi.fn();

  function makeClient() {
    return {
      connect: vi.fn(),
      close: vi.fn(),
      isConnected: vi.fn().mockReturnValue(true),
      protocolName: vi.fn().mockReturnValue("mock"),
      supportedLanguages: vi.fn().mockReturnValue([]),
      threads: vi.fn().mockResolvedValue([]),
      stack: vi.fn().mockResolvedValue([]),
      threadState: vi.fn(),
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
      waitForEvent: vi.fn().mockResolvedValue(null),
      eval: vi.fn(),
      supportsFeature: vi.fn().mockReturnValue(false),
    };
  }

  class Mgr {
    createSession = vi.fn().mockResolvedValue("session-1");
    getSession = vi.fn().mockReturnValue({ client: makeClient() });
    getCurrentClient = vi.fn().mockReturnValue(makeClient());
    getCurrentSessionInfo = vi.fn().mockReturnValue({
      id: "session-1",
      protocol: "mock",
      target: "mock:0",
    });
    getActiveThread = vi.fn().mockReturnValue(undefined);
    getActiveFrameIndex = vi.fn().mockReturnValue(0);
    setActiveThread = vi.fn();
    setActiveFrameIndex = vi.fn();
    closeAllSessions = vi.fn().mockResolvedValue(undefined);
  }

  return { resolveDebugConfigMock: resolveMock, MockSessionManager: Mgr };
});

vi.mock("../../session/manager.js", () => ({
  SessionManager: MockSessionManager,
}));

vi.mock("../config/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/index.js")>();
  return {
    ...actual,
    resolveDebugConfig: (...args: unknown[]) => resolveDebugConfigMock(...args),
  };
});

describe("Debugger.connect config fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("falls back to resolveDebugConfig when no config is passed", async () => {
    resolveDebugConfigMock.mockResolvedValue({
      protocol: "dlv",
      host: "10.1.2.3",
      port: 2345,
      timeout: 30000,
    });

    const dbg = await Debugger.connect();

    expect(dbg.isConnected).toBe(true);
    expect(dbg.config.protocol).toBe("dlv");
    expect(dbg.config.host).toBe("10.1.2.3");
    expect(dbg.config.port).toBe(2345);
    expect(resolveDebugConfigMock).toHaveBeenCalledTimes(1);
    expect(resolveDebugConfigMock).toHaveBeenCalledWith();
  });

  it("does not call resolveDebugConfig when an explicit config is passed", async () => {
    const dbg = await Debugger.connect({ protocol: "jdwp", port: 5005 });

    expect(dbg.isConnected).toBe(true);
    expect(dbg.config.protocol).toBe("jdwp");
    expect(resolveDebugConfigMock).not.toHaveBeenCalled();
  });

  it("does not call resolveDebugConfig for a protocol name string", async () => {
    const dbg = await Debugger.connect("jdwp");

    expect(dbg.isConnected).toBe(true);
    expect(dbg.config.protocol).toBe("jdwp");
    expect(resolveDebugConfigMock).not.toHaveBeenCalled();
  });
});
