/**
 * Unit tests for the DAP wire transport (src/protocol/dap/transport.ts)
 *
 * node:net is replaced with a fake socket so the Content-Length framing,
 * response/event dispatch and lifecycle branches are exercised
 * deterministically.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes, ErrorType } from "../../errors.js";

const netMock = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;

  class FakeSocket {
    handlers = new Map<string, Handler[]>();
    writes: Array<{ data: Buffer; cb?: (err?: Error) => void }> = [];
    connectCb?: () => void;
    writeError: Error | undefined = undefined;
    destroyed = false;
    ended = false;
    listenersRemoved = false;

    on(event: string, cb: Handler): this {
      const list = this.handlers.get(event) ?? [];
      list.push(cb);
      this.handlers.set(event, list);
      return this;
    }

    removeListener(event: string, cb: Handler): this {
      const list = this.handlers.get(event) ?? [];
      const index = list.indexOf(cb);
      if (index >= 0) {
        list.splice(index, 1);
      }
      if (list.length === 0) {
        this.handlers.delete(event);
      }
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const cb of [...(this.handlers.get(event) ?? [])]) {
        cb(...args);
      }
    }

    hasListener(event: string): boolean {
      return (this.handlers.get(event) ?? []).length > 0;
    }

    setTimeout(): void {}

    connect(_port: number, _host: string, cb: () => void): void {
      this.connectCb = cb;
      queueMicrotask(cb);
    }

    write(data: Buffer, cb?: (err?: Error) => void): boolean {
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

const { DAPTransport } = await import("../transport.js");
type DAPEvent = import("../transport.js").DAPEvent;
type DAPTransportType = InstanceType<typeof DAPTransport>;

interface FakeSocketLike {
  emit(event: string, ...args: unknown[]): void;
  hasListener(event: string): boolean;
  writes: Array<{ data: Buffer; cb?: (err?: Error) => void }>;
  handlers: Map<string, Array<(...args: unknown[]) => void>>;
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

function frame(message: Record<string, unknown>): Buffer {
  const json = JSON.stringify(message);
  return Buffer.from(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`, "utf-8");
}

function response(requestSeq: number, success = true): Record<string, unknown> {
  return {
    seq: requestSeq + 100,
    type: "response",
    request_seq: requestSeq,
    command: "threads",
    success,
    ...(success ? {} : { message: "adapter failed" }),
    body: success ? { threads: [] } : undefined,
  };
}

let transport: DAPTransportType;

beforeEach(() => {
  netMock.instances.length = 0;
  transport = new DAPTransport("127.0.0.1", 4711, 1000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("lifecycle", () => {
  it("starts disconnected", () => {
    expect(transport.isConnected()).toBe(false);
  });

  it("connects and attaches the data listener", async () => {
    await transport.connect();
    expect(transport.isConnected()).toBe(true);
    expect(latestSocket().hasListener("data")).toBe(true);
  });

  it("is a no-op when already connected", async () => {
    await transport.connect();
    const count = netMock.instances.length;
    await transport.connect();
    expect(netMock.instances.length).toBe(count);
  });

  it("rejects with ConnectionFailed on socket errors", async () => {
    const promise = transport.connect();
    latestSocket().emit("error", new Error("ECONNREFUSED"));
    await expect(promise).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionFailed,
      message: "Failed to connect to DAP server at 127.0.0.1:4711",
    });
    // The queued connect callback must not flip the flag after a failure.
    expect(transport.isConnected()).toBe(false);
  });

  it("rejects with ConnectionTimeout and destroys the socket on timeout", async () => {
    const promise = transport.connect();
    const socket = latestSocket();
    // The queued connect callback only runs after this synchronous block.
    socket.emit("timeout");
    await expect(promise).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionTimeout,
    });
    expect(socket.destroyed).toBe(true);
  });

  it("rejects pending requests when the socket closes", async () => {
    await transport.connect();
    const socket = latestSocket();
    const pending = transport.sendRequest("threads");
    const assertion = expect(pending).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionClosed,
      message: "Connection closed",
    });
    socket.emit("close");
    await assertion;
    expect(transport.isConnected()).toBe(false);
  });

  it("close ends the socket and detaches the data listener", async () => {
    await transport.connect();
    const socket = latestSocket();
    await transport.close();
    expect(socket.ended).toBe(true);
    expect(socket.hasListener("data")).toBe(false);
    expect(transport.isConnected()).toBe(false);
  });

  it("close is a no-op when never connected", async () => {
    await expect(transport.close()).resolves.toBeUndefined();
    expect(netMock.instances).toHaveLength(0);
  });
});

describe("sendRequest", () => {
  it("throws ConnectionClosed when not connected", async () => {
    await expect(transport.sendRequest("threads")).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionClosed,
      message: "Not connected to DAP server",
    });
  });

  it("encodes Content-Length framed JSON requests", async () => {
    await transport.connect();
    const socket = latestSocket();
    const pending = transport.sendRequest("threads", { format: "full" });
    expect(socket.writes).toHaveLength(1);
    const sent = socket.writes[0]!.data.toString("utf-8");
    const expected = JSON.stringify({
      seq: 1,
      type: "request",
      command: "threads",
      arguments: { format: "full" },
    });
    expect(sent).toBe(`Content-Length: ${Buffer.byteLength(expected)}\r\n\r\n${expected}`);
    socket.emit("data", frame(response(1)));
    await expect(pending).resolves.toMatchObject({ success: true, body: { threads: [] } });
  });

  it("resolves the matching response by request_seq", async () => {
    await transport.connect();
    const socket = latestSocket();
    const first = transport.sendRequest("threads");
    const second = transport.sendRequest("scopes");
    socket.emit("data", frame(response(2)));
    socket.emit("data", frame(response(1)));
    await expect(second).resolves.toMatchObject({ command: "threads" });
    await expect(first).resolves.toMatchObject({ command: "threads" });
  });

  it("rejects failed responses with ProtocolError", async () => {
    await transport.connect();
    const socket = latestSocket();
    const pending = transport.sendRequest("threads");
    socket.emit("data", frame(response(1, false)));
    await expect(pending).rejects.toMatchObject({
      type: ErrorType.CommandError,
      numericCode: ErrorCodes.ProtocolError,
      message: "adapter failed",
    });
  });

  it("rejects with Timeout when the adapter never responds", async () => {
    vi.useFakeTimers();
    await transport.connect();
    const pending = transport.sendRequest("threads");
    const assertion = expect(pending).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.Timeout,
      message: "DAP request 'threads' timed out after 1000ms",
    });
    vi.advanceTimersByTime(1000);
    await assertion;
  });

  it("rejects when the write callback reports an error", async () => {
    await transport.connect();
    const socket = latestSocket();
    socket.writeError = new Error("EPIPE");
    await expect(transport.sendRequest("threads")).rejects.toMatchObject({
      type: ErrorType.ConnectionError,
      numericCode: ErrorCodes.ConnectionClosed,
      message: "Failed to send DAP request: EPIPE",
    });
  });
});

describe("event dispatch", () => {
  it("delivers events to registered handlers", async () => {
    await transport.connect();
    const seen: string[] = [];
    transport.onEvent("stopped", (event) => seen.push((event as DAPEvent).event));
    latestSocket().emit("data", frame({ seq: 1, type: "event", event: "stopped", body: {} }));
    expect(seen).toEqual(["stopped"]);
  });

  it("delivers every event to the catch-all handler", async () => {
    await transport.connect();
    const seen: string[] = [];
    transport.onEvent("*", (event) => seen.push((event as DAPEvent).event));
    const socket = latestSocket();
    socket.emit("data", frame({ seq: 1, type: "event", event: "stopped", body: {} }));
    socket.emit("data", frame({ seq: 2, type: "event", event: "exited", body: {} }));
    expect(seen).toEqual(["stopped", "exited"]);
  });

  it("offEvent removes the handler", async () => {
    await transport.connect();
    const seen: string[] = [];
    transport.onEvent("stopped", (event) => seen.push((event as DAPEvent).event));
    transport.offEvent("stopped");
    latestSocket().emit("data", frame({ seq: 1, type: "event", event: "stopped", body: {} }));
    expect(seen).toEqual([]);
  });

  it("ignores events without handlers", async () => {
    await transport.connect();
    expect(() =>
      latestSocket().emit("data", frame({ seq: 1, type: "event", event: "continued", body: {} })),
    ).not.toThrow();
  });

  it("ignores server-to-client requests", async () => {
    await transport.connect();
    expect(() =>
      latestSocket().emit(
        "data",
        frame({ seq: 1, type: "request", command: "runInTerminal", arguments: {} }),
      ),
    ).not.toThrow();
  });
});

describe("framing", () => {
  it("reassembles messages split across chunks", async () => {
    await transport.connect();
    const pending = transport.sendRequest("threads");
    const payload = frame(response(1));
    latestSocket().emit("data", payload.subarray(0, 8));
    latestSocket().emit("data", payload.subarray(8));
    await expect(pending).resolves.toMatchObject({ success: true });
  });

  it("buffers partial bodies until the full content length arrives", async () => {
    await transport.connect();
    const pending = transport.sendRequest("threads");
    const payload = frame(response(1));
    const headerEnd = payload.indexOf("\r\n\r\n") + 4;
    latestSocket().emit("data", payload.subarray(0, headerEnd + 5));
    latestSocket().emit("data", payload.subarray(headerEnd + 5));
    await expect(pending).resolves.toMatchObject({ success: true });
  });

  it("reassembles bodies whose multibyte characters are split across chunks", async () => {
    await transport.connect();
    const pending = transport.sendRequest("threads");
    const payload = frame({
      seq: 101,
      type: "response",
      request_seq: 1,
      command: "threads",
      success: true,
      body: { threads: [{ name: "主线程🧵" }] },
    });
    // Split inside the 4-byte emoji so a string-based buffer would corrupt it
    const splitAt = payload.length - 2;
    latestSocket().emit("data", payload.subarray(0, splitAt));
    latestSocket().emit("data", payload.subarray(splitAt));
    await expect(pending).resolves.toMatchObject({
      success: true,
      body: { threads: [{ name: "主线程🧵" }] },
    });
  });

  it("processes multiple frames delivered in one chunk", async () => {
    await transport.connect();
    const first = transport.sendRequest("threads");
    const second = transport.sendRequest("scopes");
    const socket = latestSocket();
    socket.emit("data", Buffer.concat([frame(response(1)), frame(response(2))]));
    await expect(first).resolves.toMatchObject({ request_seq: 1 });
    await expect(second).resolves.toMatchObject({ request_seq: 2 });
  });

  it("skips malformed headers without breaking the stream", async () => {
    await transport.connect();
    const pending = transport.sendRequest("threads");
    const socket = latestSocket();
    socket.emit("data", Buffer.from("garbage-header\r\n\r\n"));
    socket.emit("data", frame(response(1)));
    await expect(pending).resolves.toMatchObject({ success: true });
  });

  it("skips bodies that are not valid JSON", async () => {
    await transport.connect();
    const pending = transport.sendRequest("threads");
    const socket = latestSocket();
    const json = JSON.stringify(response(1));
    const broken = Buffer.from(
      `Content-Length: ${Buffer.byteLength(json)}\r\n\r\nnot-json` + json.slice(7),
    );
    socket.emit("data", broken);
    socket.emit("data", frame(response(1)));
    await expect(pending).resolves.toMatchObject({ success: true });
  });

  it("waits for more data when no complete header is present", async () => {
    await transport.connect();
    const pending = transport.sendRequest("threads");
    const payload = frame(response(1));
    latestSocket().emit("data", payload.subarray(0, 4));
    latestSocket().emit("data", payload.subarray(4));
    await expect(pending).resolves.toMatchObject({ success: true });
  });

  it("reassembles a message whose UTF-8 body is split inside a multi-byte character", async () => {
    await transport.connect();
    const pending = transport.sendRequest("threads");
    const json = JSON.stringify({ ...response(1), body: { note: "运行中" } });
    const payload = Buffer.from(
      `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`,
      "utf-8",
    );
    // Split inside the multi-byte run so the first chunk ends mid-character
    const splitAt = payload.length - 4;
    latestSocket().emit("data", payload.subarray(0, splitAt));
    latestSocket().emit("data", payload.subarray(splitAt));
    const res = await pending;
    expect(res.success).toBe(true);
    expect((res.body as { note: string }).note).toBe("运行中");
    expect(transport.getMalformedMessageCount()).toBe(0);
  });

  it("parses a fully-received multi-byte message immediately (byte-accurate framing)", async () => {
    await transport.connect();
    const seen: DAPEvent[] = [];
    transport.onEvent("stopped", (event) => seen.push(event as DAPEvent));
    // Byte length exceeds char length: a character-count framing check would
    // hold this message until more data arrived.
    latestSocket().emit(
      "data",
      frame({ seq: 1, type: "event", event: "stopped", body: { reason: "断点" } }),
    );
    expect(seen).toHaveLength(1);
    expect((seen[0]!.body as { reason: string }).reason).toBe("断点");
  });

  it("counts bodies that are not valid JSON", async () => {
    await transport.connect();
    expect(transport.getMalformedMessageCount()).toBe(0);
    const pending = transport.sendRequest("threads");
    const socket = latestSocket();
    const json = JSON.stringify(response(1));
    const broken = Buffer.from(
      `Content-Length: ${Buffer.byteLength(json)}\r\n\r\nnot-json` + json.slice(7),
    );
    socket.emit("data", broken);
    expect(transport.getMalformedMessageCount()).toBe(1);
    socket.emit("data", frame(response(1)));
    await expect(pending).resolves.toMatchObject({ success: true });
  });
});

describe("multi-handler registration", () => {
  it("delivers one event to every handler in registration order", async () => {
    await transport.connect();
    const calls: string[] = [];
    transport.onEvent("stopped", () => calls.push("first"));
    transport.onEvent("stopped", () => calls.push("second"));
    latestSocket().emit("data", frame({ seq: 1, type: "event", event: "stopped", body: {} }));
    expect(calls).toEqual(["first", "second"]);
  });

  it("does not invoke the same handler reference twice", async () => {
    await transport.connect();
    const calls: string[] = [];
    const handler = () => calls.push("once");
    transport.onEvent("stopped", handler);
    transport.onEvent("stopped", handler);
    latestSocket().emit("data", frame({ seq: 1, type: "event", event: "stopped", body: {} }));
    expect(calls).toEqual(["once"]);
  });
});
