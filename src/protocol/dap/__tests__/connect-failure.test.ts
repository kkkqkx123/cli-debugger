/**
 * Tests for BaseDAPClient.connect() failure handling:
 * - launch/attach request failures must surface as APIError
 * - a missing "initialized" event must fail with a timeout error
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DebugPyClient } from "../../py-debug/client.js";
import type { DebugConfig } from "../../../types/config.js";

// vi.mock factories are hoisted to the top of the file, so every variable
// they reference must be created via vi.hoisted.
const mocks = vi.hoisted(() => {
  const sendRequest = vi.fn<(command: string, args?: unknown) => Promise<unknown>>();
  const close = vi.fn<() => Promise<void>>();
  const onEvent = vi.fn<(event: string, handler: (e: unknown) => void) => void>();
  const connect = vi.fn<() => Promise<void>>();
  class MockDAPTransport {
    constructor(
      public host: string,
      public port: number,
      public timeout: number,
    ) {}
    connect = connect;
    onEvent = onEvent;
    sendRequest = sendRequest;
    close = close;
    isConnected(): boolean {
      return true;
    }
  }
  return { sendRequest, close, onEvent, connect, MockDAPTransport };
});

vi.mock("../transport.js", () => ({
  DAPTransport: mocks.MockDAPTransport,
}));

const sendRequestMock = mocks.sendRequest;
const closeMock = mocks.close;

const base = (overrides: Partial<DebugConfig> = {}): DebugConfig =>
  ({
    protocol: "py-debug",
    host: "127.0.0.1",
    port: 5678,
    timeout: 30000,
    ...overrides,
  }) as DebugConfig;

/** Standard initialize response with advertised exception filters */
const INIT_RESPONSE = {
  body: {
    supportsConditionalBreakpoints: true,
    supportsSetVariable: true,
    exceptionBreakpointFilters: [
      { filter: "raised", label: "Caught Exceptions", default: false },
      { filter: "uncaught", label: "Uncaught Exceptions", default: true },
      { filter: "userUnhandled", label: "User Uncaught Exceptions", default: false },
    ],
  },
};

beforeEach(() => {
  sendRequestMock.mockReset();
  closeMock.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("BaseDAPClient.connect failure handling", () => {
  it("rejects with the launch error when the launch/attach request fails", async () => {
    sendRequestMock.mockImplementation((command: string) => {
      if (command === "initialize") return Promise.resolve(INIT_RESPONSE);
      if (command === "launch" || command === "attach") {
        return Promise.reject(new Error("debugpy target not found"));
      }
      return Promise.resolve({});
    });

    const client = new DebugPyClient(base());
    await expect(client.connect()).rejects.toThrow(/debugpy target not found/);
    expect(closeMock).toHaveBeenCalled();
  });

  it("rejects with a timeout error when the adapter never emits 'initialized'", async () => {
    vi.useFakeTimers();
    sendRequestMock.mockImplementation((command: string) => {
      if (command === "initialize") return Promise.resolve(INIT_RESPONSE);
      // launch/attach never resolves (deferred forever)
      return new Promise(() => {});
    });

    const client = new DebugPyClient(base({ timeout: 300 }));
    const expectation = expect(client.connect()).rejects.toThrow(
      /did not emit the 'initialized' event within 300ms/,
    );
    await vi.advanceTimersByTimeAsync(400);
    await expectation;
    expect(closeMock).toHaveBeenCalled();
  });

  it("resolves when the initialized event arrives and sends configurationDone", async () => {
    sendRequestMock.mockImplementation((command: string) => {
      if (command === "initialize") return Promise.resolve(INIT_RESPONSE);
      if (command === "launch" || command === "attach") return Promise.resolve({});
      return Promise.resolve({});
    });

    // Capture the initialized handler so the test can emit the event
    const holder: { initialized: ((e?: unknown) => void) | null } = { initialized: null };
    mocks.onEvent.mockImplementation((event, handler) => {
      if (event === "initialized") holder.initialized = () => handler({ event: "initialized" });
    });

    const client = new DebugPyClient(base());
    const pending = client.connect();
    // Let the launch request settle, then emit initialized
    await Promise.resolve();
    await Promise.resolve();
    holder.initialized?.();
    await expect(pending).resolves.toBeUndefined();
    expect(client.isConnected()).toBe(true);
    const sentCommands = sendRequestMock.mock.calls.map((c) => c[0]);
    expect(sentCommands).toContain("configurationDone");
  });
});

describe("exception filter negotiation", () => {
  function makeClient(): DebugPyClient {
    const client = new DebugPyClient(base());
    // Inject advertised filters as parsed from the initialize response
    (
      client as unknown as {
        exceptionBreakpointFilters: Array<{ filter: string }>;
      }
    ).exceptionBreakpointFilters = [
      { filter: "raised" },
      { filter: "uncaught" },
      { filter: "userUnhandled" },
    ];
    return client;
  }

  it("resolves exact filter names", () => {
    const client = makeClient();
    const resolve = (client as unknown as {
      resolveExceptionFilter: (name: string) => string;
    }).resolveExceptionFilter.bind(client);
    expect(resolve("uncaught")).toBe("uncaught");
    expect(resolve("raised")).toBe("raised");
  });

  it("maps common aliases to advertised filters", () => {
    const client = makeClient();
    const resolve = (client as unknown as {
      resolveExceptionFilter: (name: string) => string;
    }).resolveExceptionFilter.bind(client);
    expect(resolve("unhandled")).toBe("uncaught");
    expect(resolve("all")).toBe("raised");
    expect(resolve("UNCAUGHT")).toBe("uncaught");
  });

  it("falls back to the first uncaught-ish filter for unknown names", () => {
    const client = makeClient();
    const resolve = (client as unknown as {
      resolveExceptionFilter: (name: string) => string;
    }).resolveExceptionFilter.bind(client);
    expect(resolve("bogus")).toBe("uncaught");
  });

  it("passes the request through when the adapter advertised no filters", () => {
    const client = new DebugPyClient(base());
    const resolve = (client as unknown as {
      resolveExceptionFilter: (name: string) => string;
    }).resolveExceptionFilter.bind(client);
    expect(resolve("anything")).toBe("anything");
  });
});
