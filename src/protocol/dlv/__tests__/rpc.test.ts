/**
 * Unit tests for the Delve JSON-RPC transport (src/protocol/dlv/rpc.ts)
 *
 * node:net is replaced with a fake socket so the wire format, error
 * mapping and lifecycle branches are exercised deterministically.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APIError, ErrorCodes, ErrorType } from "../../errors.js";

const netMock = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;

  class FakeSocket {
    handlers = new Map<string, Handler[]>();
    writes: Array<{ data: string; cb?: (err?: Error) => void }> = [];
    connectCb?: () => void;
    autoConnect = true;
    writeError: Error | undefined = undefined;
    destroyed = false;
    ended = false;

    on(event: string, cb: Handler): this {
      const list = this.handlers.get(event) ?? [];
      list.push(cb);
      this.handlers.set(event, list);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const cb of [...(this.handlers.get(event) ?? [])]) {
        cb(...args);
      }
    }

    removeAllListeners(): void {
      this.handlers.clear();
    }

    setTimeout(): void {}

    connect(_port: number, _host: string, cb: () => void): void {
      this.connectCb = cb;
      if (this.autoConnect) {
        queueMicrotask(cb);
      }
    }

    write(data: string, _encoding: string, cb?: (err?: Error) => void): boolean {
      this.writes.push({ data, cb });
      cb?.(this.writeError);
      return true;
    }

    destroy(): void {
      this.destroyed = true;
    }

    end(cb?: () => void): void {
      this.ended = true;
      cb?.();
    }
  }

  return { FakeSocket, instances: [] as FakeSocket[] };
});

vi.mock("node:net", () => ({
  Socket: class {
    constructor() {
      const socket = new netMock.FakeSocket();
      netMock.instances.push(socket);
      return socket;
    }
  },
}));

const { DlvRpcClient, createRpcClient } = await import("../rpc.js");

interface FakeSocketLike {
  emit(event: string, ...args: unknown[]): void;
  writes: Array<{ data: string; cb?: (err?: Error) => void }>;
  handlers: Map<string, Array<(...args: unknown[]) => void>>;
  autoConnect: boolean;
  writeError: Error | undefined;
  destroyed: boolean;
  ended: boolean;
}

function latestSocket(): FakeSocketLike {
  const socket = netMock.instances[netMock.instances.length - 1];
  if (socket === undefined) {
    throw new Error("no socket created");
  }
  return socket as unknown as FakeSocketLike;
}

function reply(socket: FakeSocketLike, id: number, result: unknown): void {
  socket.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`));
}

function replyError(
  socket: FakeSocketLike,
  id: number,
  error: unknown,
): void {
  socket.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id, error })}\n`));
}

let client: InstanceType<typeof DlvRpcClient>;

beforeEach(() => {
  netMock.instances.length = 0;
  client = new DlvRpcClient(1000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("lifecycle", () => {
  it("starts disconnected", () => {
    expect(client.isConnected()).toBe(false);
  });

  it("connects and reports the connected state", async () => {
    await client.connect("127.0.0.1", 2345);
    expect(client.isConnected()).toBe(true);
    const socket = latestSocket();
    expect(socket.autoConnect).toBe(true);
  });

  it("is a no-op when already connected", async () => {
    await client.connect("127.0.0.1", 2345);
    const count = netMock.instances.length;
    await client.connect("127.0.0.1", 2345);
    expect(netMock.instances.length).toBe(count);
  });

  it("rejects with ConnectionFailed on socket errors during connect", async () => {
    const promise = client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    socket.emit("error", new Error("ECONNREFUSED"));
    await expect(promise).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionFailed,
      message: "Failed to connect to 127.0.0.1:2345",
    });
    // The queued connect callback must not flip the flag after a failure.
    expect(client.isConnected()).toBe(false);
  });

  it("destroys the socket and rejects with ConnectionTimeout on connect timeout", async () => {
    const promise = client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    // The queued connect callback only runs after this synchronous block,
    // so emitting timeout first takes the timeout branch.
    socket.emit("timeout");
    await expect(promise).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionTimeout,
      message: "Connection to 127.0.0.1:2345 timed out",
    });
    expect(socket.destroyed).toBe(true);
  });

  it("marks the client disconnected and rejects pending requests when the socket closes", async () => {
    await client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    const pending = client.call("State");
    socket.emit("close");
    await expect(pending).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionClosed,
      message: "Connection closed",
    });
    expect(client.isConnected()).toBe(false);
  });

  it("rejects pending requests and ends the socket on close", async () => {
    await client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    const pending = client.call("State");
    const pendingPromise = expect(pending).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionClosed,
      message: "Connection closed",
    });
    await client.close();
    await pendingPromise;
    expect(socket.ended).toBe(true);
    expect(client.isConnected()).toBe(false);
  });

  it("close is a no-op when not connected", async () => {
    await expect(client.close()).resolves.toBeUndefined();
    expect(netMock.instances).toHaveLength(0);
  });
});

describe("call", () => {
  it("throws ConnectionClosed when not connected", async () => {
    await expect(client.call("State")).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionClosed,
      message: "Not connected",
    });
  });

  it("sends newline-delimited JSON-RPC requests and resolves results", async () => {
    await client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    const pending = client.call("State.Get", [true]);
    expect(socket.writes).toHaveLength(1);
    expect(socket.writes[0]?.data).toBe(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "State.Get", params: [true] })}\n`,
    );
    reply(socket, 1, { Position: { Line: 10 } });
    await expect(pending).resolves.toEqual({ Position: { Line: 10 } });
  });

  it("matches responses by request id", async () => {
    await client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    const first = client.call("A");
    const second = client.call("B");
    reply(socket, 2, "second");
    await expect(second).resolves.toBe("second");
    reply(socket, 1, "first");
    await expect(first).resolves.toBe("first");
  });

  it("rejects with Timeout when the server never responds", async () => {
    vi.useFakeTimers();
    await client.connect("127.0.0.1", 2345);
    const pending = client.call("Slow");
    const assertion = expect(pending).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.Timeout,
      message: "Request Slow timed out",
    });
    vi.advanceTimersByTime(1000);
    await assertion;
  });

  it("rejects when the write callback reports an error", async () => {
    await client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    socket.writeError = new Error("EPIPE");
    await expect(client.call("Broken")).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionClosed,
      message: "Failed to send request: Broken",
    });
  });
});

describe("notify", () => {
  it("throws ConnectionClosed when not connected", () => {
    expect(() => client.notify("Detach")).toThrow(APIError);
  });

  it("writes notifications without a request id", async () => {
    await client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    client.notify("Detach", [false]);
    expect(socket.writes[0]?.data).toBe(
      `${JSON.stringify({ jsonrpc: "2.0", method: "Detach", params: [false] })}\n`,
    );
  });
});

describe("response parsing", () => {
  it("reassembles responses split across chunks", async () => {
    await client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    const pending = client.call("State");
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: 42 })}\n`;
    socket.emit("data", Buffer.from(payload.slice(0, 10)));
    socket.emit("data", Buffer.from(payload.slice(10)));
    await expect(pending).resolves.toBe(42);
  });

  it("ignores whitespace-only lines", async () => {
    await client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    expect(() => socket.emit("data", Buffer.from("  \n"))).not.toThrow();
  });

  it("rejects all pending requests when the server sends invalid JSON", async () => {
    await client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    const pending = client.call("State");
    socket.emit("data", Buffer.from("not json at all\n"));
    await expect(pending).rejects.toMatchObject({
      type: ErrorType.ProtocolError,
      numericCode: ErrorCodes.DecodeError,
      message: "Invalid JSON response from server",
    });
  });

  it("ignores responses without a matching pending request", async () => {
    await client.connect("127.0.0.1", 2345);
    const socket = latestSocket();
    expect(() => reply(socket, 99, "orphan")).not.toThrow();
  });
});

describe("rpc error mapping", () => {
  beforeEach(async () => {
    await client.connect("127.0.0.1", 2345);
  });

  it.each([
    [
      { code: 1, message: "boom" },
      { type: ErrorType.CommandError, numericCode: ErrorCodes.InternalError, message: "boom" },
    ],
    [
      { code: 2, message: "bad param" },
      { type: ErrorType.InputError, numericCode: ErrorCodes.InvalidInput, message: "bad param" },
    ],
    [
      { code: 3, message: "nope" },
      { type: ErrorType.CommandError, numericCode: ErrorCodes.NotFound, message: "nope" },
    ],
    [
      { code: 4, message: "unreadable" },
      { type: ErrorType.CommandError, numericCode: ErrorCodes.NotReadable, message: "unreadable" },
    ],
    [
      { code: 5, message: "unsupported" },
      { type: ErrorType.CommandError, numericCode: ErrorCodes.NotSupported, message: "unsupported" },
    ],
    [
      { numericCode: 5001, message: "process exited" },
      { type: ErrorType.CommandError, numericCode: ErrorCodes.InternalError, message: "process exited" },
    ],
    [
      { numericCode: 4242, message: "unknown" },
      { type: ErrorType.CommandError, numericCode: ErrorCodes.InternalError, message: "unknown" },
    ],
    [
      { message: "no code" },
      { type: ErrorType.CommandError, numericCode: ErrorCodes.InternalError, message: "no code" },
    ],
  ])("maps error %j to the expected APIError", async (rpcError, expected) => {
    const pending = client.call("Whatever");
    replyError(latestSocket(), 1, rpcError);
    await expect(pending).rejects.toMatchObject(expected);
  });

  it("maps string errors to CommandError/InternalError", async () => {
    const pending = client.call("Whatever");
    replyError(latestSocket(), 1, "plain string error");
    await expect(pending).rejects.toMatchObject({
      type: ErrorType.CommandError,
      numericCode: ErrorCodes.InternalError,
      message: "plain string error",
    });
  });

  it("falls back to a generic message when the error object has no message", async () => {
    const pending = client.call("Whatever");
    replyError(latestSocket(), 1, { code: 3 });
    await expect(pending).rejects.toMatchObject({
      numericCode: ErrorCodes.NotFound,
      message: "Delve error (code: 3)",
    });
  });
});

describe("createRpcClient", () => {
  it("creates a client instance", () => {
    expect(createRpcClient()).toBeInstanceOf(DlvRpcClient);
    expect(createRpcClient(500)).toBeInstanceOf(DlvRpcClient);
  });
});
