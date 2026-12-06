/**
 * Tests for DAP hit-count breakpoint requests
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DebugConfig } from "../../../types/config.js";

const mockSendRequest = vi.fn();
const eventCallbacks = new Map<string, Array<(...args: unknown[]) => void>>();

vi.mock("../transport.js", () => ({
  DAPTransport: class MockDAPTransport {
    connect = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    isConnected = vi.fn().mockReturnValue(true);
    sendRequest = mockSendRequest;
    onEvent = vi.fn((event: string, callback: (...args: unknown[]) => void) => {
      if (!eventCallbacks.has(event)) eventCallbacks.set(event, []);
      eventCallbacks.get(event)!.push(callback);
    });
    offEvent = vi.fn();
  },
}));

import { BaseDAPClient, type DAPAdapterConfig } from "../client.js";

class TestDAPClient extends BaseDAPClient {
  constructor(config: DebugConfig) {
    const adapterConfig: DAPAdapterConfig = {
      name: "test-debug",
      languages: ["test"],
      runtimeName: "test-runtime",
      protocolVersion: "1.0.0",
      launchConfig: {},
    };
    super(config, adapterConfig);
  }
}

const dispatch = (event: string): void => {
  for (const cb of eventCallbacks.get(event) ?? []) cb();
};

const config: DebugConfig = {
  protocol: "test-debug",
  host: "127.0.0.1",
  port: 9000,
  timeout: 1000,
};

describe("DAP hit count", () => {
  let client: TestDAPClient;

  beforeEach(() => {
    vi.clearAllMocks();
    eventCallbacks.clear();
    client = new TestDAPClient(config);
    mockSendRequest.mockImplementation((command: string) => {
      switch (command) {
        case "initialize":
          return Promise.resolve({ body: { adapterID: "test-debug" } });
        case "launch":
          setImmediate(() => dispatch("initialized"));
          return Promise.resolve({});
        default:
          return Promise.resolve({ body: { breakpoints: [{ id: 1, verified: true, line: 10 }] } });
      }
    });
  });

  it("passes hitCondition to setBreakpoints", async () => {
    await client.connect();
    mockSendRequest.mockResolvedValue({ body: { breakpoints: [{ id: 1, verified: true, line: 10 }] } });

    await client.setBreakpoint("/src/main.ts:10", undefined, "line", 3);

    expect(mockSendRequest).toHaveBeenCalledWith("setBreakpoints", {
      source: { path: "/src/main.ts" },
      breakpoints: [{ line: 10, hitCondition: "=3" }],
    });
  });

  it("passes hitCondition to setFunctionBreakpoints", async () => {
    await client.connect();
    mockSendRequest.mockResolvedValue({ body: { breakpoints: [{ id: 2 }] } });

    await client.setBreakpoint("main", undefined, "method-entry", 2);

    expect(mockSendRequest).toHaveBeenCalledWith("setFunctionBreakpoints", {
      breakpoints: [{ name: "main", condition: undefined, hitCondition: "=2" }],
    });
  });
});
