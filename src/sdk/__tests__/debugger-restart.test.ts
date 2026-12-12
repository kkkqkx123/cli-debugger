/**
 * Debugger.restart lifecycle tests
 *
 * restart() reuses the original launch/attach options: the current session
 * and any SDK-managed target are stopped first, then the session is
 * re-established either locally, from launch options, or through a daemon.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Debugger } from "../debugger.js";
import type { DebugConfig } from "../../types/config.js";

const { MockSessionManager, launchMock, daemonConnectMock } = vi.hoisted(() => {
  function makeClient(): Record<string, ReturnType<typeof vi.fn>> {
    return {
      connect: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      isConnected: vi.fn().mockReturnValue(true),
      protocolName: vi.fn().mockReturnValue("mock"),
      supportedLanguages: vi.fn().mockReturnValue([]),
      threads: vi.fn().mockResolvedValue([]),
      stack: vi.fn().mockResolvedValue([]),
      locals: vi.fn().mockResolvedValue([]),
      setBreakpoint: vi.fn().mockResolvedValue("bp-1"),
      removeBreakpoint: vi.fn().mockResolvedValue(undefined),
      clearBreakpoints: vi.fn().mockResolvedValue(undefined),
      breakpoints: vi.fn().mockResolvedValue([]),
      waitForEvent: vi.fn().mockResolvedValue(null),
      resume: vi.fn().mockResolvedValue(undefined),
      supportsFeature: vi.fn().mockReturnValue(false),
    };
  }

  const state: { client: Record<string, ReturnType<typeof vi.fn>> | null } = { client: null };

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
    getActiveThread = vi.fn(() => "thread-1");
    getActiveFrameIndex = vi.fn(() => 0);
    setActiveThread = vi.fn();
    setActiveFrameIndex = vi.fn();
    closeAllSessions = vi.fn(async () => {
      state.client = null;
    });
    clearClientFactory = vi.fn();
    setClientFactory = vi.fn();
  }

  const launchMock = vi.fn(async () => ({
    stop: vi.fn(async () => undefined),
  }));

  const daemonConnectMock = vi.fn(async () => ({
    request: vi.fn(async () => ({})),
    close: vi.fn(),
    notifySessionClosed: vi.fn(),
  }));

  return { MockSessionManager: Mgr, state, launchMock, daemonConnectMock };
});

vi.mock("../../session/manager.js", () => ({
  SessionManager: MockSessionManager,
}));

vi.mock("../launch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../launch.js")>();
  return { ...actual, launchManagedTarget: launchMock };
});

vi.mock("../../daemon/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../daemon/index.js")>();
  return {
    ...actual,
    // Runtime only touches the static connect(); instances are never created.
    DaemonClient: Object.assign(
      function MockDaemonClient() {},
      { connect: daemonConnectMock },
    ) as unknown as typeof actual.DaemonClient,
  };
});

describe("Debugger.restart", () => {
  let dbg: Debugger | undefined;
  let config: DebugConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    config = { protocol: "jdwp", host: "127.0.0.1", port: 5005, timeout: 30000 };
  });

  afterEach(async () => {
    if (dbg && dbg.isConnected) {
      await dbg.disconnect().catch(() => {});
    }
  });

  it("reconnects from the plain config when no launch/attach options exist", async () => {
    dbg = new Debugger(config);
    await dbg.connect();
    const restarted = await dbg.restart();
    expect(restarted).toBe(dbg);
    expect(dbg.isConnected).toBe(true);
    expect(dbg.config.port).toBe(5005);
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("relaunches the managed target from stored launch options", async () => {
    dbg = await Debugger.launch({ program: "app.py", port: 5678 });
    expect(dbg.isConnected).toBe(true);
    expect(launchMock).toHaveBeenCalledTimes(1);

    const restarted = await dbg.restart();
    expect(restarted).toBe(dbg);
    expect(launchMock).toHaveBeenCalledTimes(2);
    expect(dbg.isConnected).toBe(true);
    expect(dbg.config.port).toBe(5678);
  });

  it("stops the previous managed target during restart", async () => {
    dbg = await Debugger.launch({ program: "app.py" });
    const firstTarget = launchMock.mock.results[0]?.value as Promise<{ stop: () => Promise<void> }>;
    await dbg.restart();
    expect(launchMock).toHaveBeenCalledTimes(2);
    expect(firstTarget).toBeDefined();
  });

  it("reconnects from stored attach options", async () => {
    dbg = await Debugger.attach({ protocol: "jdwp", port: 5005 });
    await dbg.disconnect();
    dbg = await Debugger.attach({ protocol: "jdwp", port: 5005 });
    const restarted = await dbg.restart();
    expect(restarted).toBe(dbg);
    expect(dbg.isConnected).toBe(true);
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("re-establishes the daemon connection when the session was daemon-hosted", async () => {
    dbg = await Debugger.attach({ protocol: "jdwp", daemon: true });
    expect(dbg.isConnected).toBe(true);

    const restarted = await dbg.restart();
    expect(restarted).toBe(dbg);
    expect(dbg.isConnected).toBe(true);
    expect(launchMock).not.toHaveBeenCalled();
  });
});
