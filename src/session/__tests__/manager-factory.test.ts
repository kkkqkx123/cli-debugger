/**
 * Tests for SessionManager client factory injection and breakpoint enable/disable
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { SessionManager } from "../manager.js";
import type { DebugProtocol } from "../../protocol/base.js";
import type { DebugEvent } from "../../types/debug.js";

function createMockClient(overrides: Partial<DebugProtocol> = {}): DebugProtocol & { enqueue: (e: DebugEvent) => void } {
  const queue: DebugEvent[] = [];
  const client = {
    connect: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    isConnected: () => true,
    protocolName: () => "mock",
    supportedLanguages: () => ["mock"],
    version: vi.fn(async () => ({ protocolVersion: "1.0", runtimeName: "mock", runtimeVersion: "1" })),
    capabilities: vi.fn(async () => ({})),
    threads: vi.fn(async () => []),
    stack: vi.fn(async () => []),
    threadState: vi.fn(async () => "idle"),
    suspend: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    stepInto: vi.fn(async () => {}),
    stepOver: vi.fn(async () => {}),
    stepOut: vi.fn(async () => {}),
    setBreakpoint: vi.fn(async () => "bp_1"),
    removeBreakpoint: vi.fn(async () => {}),
    clearBreakpoints: vi.fn(async () => {}),
    breakpoints: vi.fn(async () => [
      { id: "bp_1", location: "a.ts:1", enabled: true, hitCount: 0 },
    ]),
    locals: vi.fn(async () => []),
    fields: vi.fn(async () => []),
    setField: vi.fn(async () => {}),
    waitForEvent: vi.fn(async () => null),
    enqueue: (e: DebugEvent) => queue.push(e),
    ...overrides,
  } as unknown as DebugProtocol & { enqueue: (e: DebugEvent) => void };
  return client;
}

function makeConfig() {
  return { protocol: "mock", host: "127.0.0.1", port: 5005, timeout: 30000 };
}

describe("SessionManager client factory", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should use the injected factory in createSession", async () => {
    const manager = new SessionManager();
    const mock = createMockClient();
    let factoryCalls = 0;
    manager.setClientFactory(async () => {
      factoryCalls++;
      return mock;
    });

    const id = await manager.createSession(makeConfig());
    expect(factoryCalls).toBe(1);
    expect(manager.getCurrentClient()).toBe(mock);
    expect(id).toContain("session_");
    await manager.closeAllSessions();
    manager.clearClientFactory();
  });

  it("should adopt daemonSessionId from the factory-created client", async () => {
    const manager = new SessionManager();
    const mock = createMockClient() as DebugProtocol & { daemonSessionId?: string };
    mock.daemonSessionId = "session_daemon_42";
    manager.setClientFactory(async () => mock);

    const id = await manager.createSession(makeConfig());
    expect(id).toBe("session_daemon_42");
    expect(manager.getCurrentSessionId()).toBe("session_daemon_42");
    await manager.closeAllSessions();
    manager.clearClientFactory();
  });

  it("should fall back to registry when factory is cleared", async () => {
    const manager = new SessionManager();
    manager.clearClientFactory();
    await expect(manager.createSession({ protocol: "not-registered", host: "127.0.0.1", port: 5005, timeout: 30000 })).rejects.toThrow(
      /not registered/,
    );
  });

  it("should register an external client without creating a connection", async () => {
    const manager = new SessionManager();
    const mock = createMockClient() as DebugProtocol & { daemonSessionId?: string };
    mock.daemonSessionId = "session_daemon_attach";

    const id = manager.registerSession(mock, makeConfig());
    expect(id).toBe("session_daemon_attach");
    expect(manager.getCurrentClient()).toBe(mock);
    expect(manager.getCurrentSessionId()).toBe("session_daemon_attach");
    expect(manager.listSessions()).toHaveLength(1);
    await manager.closeAllSessions();
  });

  it("should generate unique session ids for rapid registrations", () => {
    const manager = new SessionManager();
    const ids = new Set<string>();
    for (let i = 0; i < 5; i++) {
      ids.add(manager.registerSession(createMockClient(), makeConfig()));
    }
    expect(ids.size).toBe(5);
    expect(manager.listSessions()).toHaveLength(5);
  });
});

describe("SessionManager breakpoint enable/disable", () => {
  it("should simulate disable via removeBreakpoint and record the breakpoint", async () => {
    const manager = new SessionManager();
    const mock = createMockClient();
    manager.setClientFactory(async () => mock);
    await manager.createSession(makeConfig());

    await manager.disableBreakpoint("bp_1");

    expect(mock.removeBreakpoint).toHaveBeenCalledWith("bp_1");
    await manager.closeAllSessions();
    manager.clearClientFactory();
  });

  it("should re-set the breakpoint on enable after simulated disable", async () => {
    const manager = new SessionManager();
    const mock = createMockClient();
    manager.setClientFactory(async () => mock);
    await manager.createSession(makeConfig());

    await manager.disableBreakpoint("bp_1");
    expect(mock.setBreakpoint).not.toHaveBeenCalled();

    await manager.enableBreakpoint("bp_1");
    expect(mock.setBreakpoint).toHaveBeenCalledWith("a.ts:1", undefined);
    await manager.closeAllSessions();
    manager.clearClientFactory();
  });

  it("should prefer extended enable/disableBreakpoint when available", async () => {
    const manager = new SessionManager();
    const mock = createMockClient({
      enableBreakpoint: vi.fn(async () => {}),
      disableBreakpoint: vi.fn(async () => {}),
    } as Partial<DebugProtocol>);
    manager.setClientFactory(async () => mock);
    await manager.createSession(makeConfig());

    await manager.disableBreakpoint("bp_1");
    expect((mock as unknown as { disableBreakpoint: ReturnType<typeof vi.fn> }).disableBreakpoint)
      .toHaveBeenCalledWith("bp_1");
    expect(mock.removeBreakpoint).not.toHaveBeenCalled();

    await manager.enableBreakpoint("bp_1");
    expect((mock as unknown as { enableBreakpoint: ReturnType<typeof vi.fn> }).enableBreakpoint)
      .toHaveBeenCalledWith("bp_1");
    expect(mock.setBreakpoint).not.toHaveBeenCalled();
    await manager.closeAllSessions();
    manager.clearClientFactory();
  });

  it("should throw when enabling a breakpoint that is not disabled", async () => {
    const manager = new SessionManager();
    const mock = createMockClient();
    manager.setClientFactory(async () => mock);
    await manager.createSession(makeConfig());

    await expect(manager.enableBreakpoint("bp_missing")).rejects.toThrow(/not disabled|not found/i);
    await manager.closeAllSessions();
    manager.clearClientFactory();
  });
});

describe("SessionManager active sessions iterator", () => {
  it("should expose active sessions for polling", async () => {
    const manager = new SessionManager();
    const mock = createMockClient();
    manager.setClientFactory(async () => mock);
    await manager.createSession(makeConfig());

    const sessions = manager.getActiveSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.client).toBe(mock);
    await manager.closeAllSessions();
    expect(manager.getActiveSessions()).toHaveLength(0);
    manager.clearClientFactory();
  });
});
