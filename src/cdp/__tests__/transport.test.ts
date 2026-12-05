/**
 * Unit tests for the CDP transport (src/cdp/transport.ts)
 *
 * Uses a local HTTP + WebSocket server to emulate a Node inspector
 * endpoint: /json/list serves the target discovery payload and the
 * same server upgrades WebSocket connections handled by `ws`.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket as WsServerSocket } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APIError } from "../../protocol/errors.js";
import { CdpTransport, escapeRegexSpecialChars } from "../transport.js";

let server: http.Server;
let wss: WebSocketServer;
let port = 0;
let serverSockets: WsServerSocket[] = [];

/** JSON body served for /json/list; tests mutate this per scenario */
let discoveryBody = "[]";

beforeAll(async () => {
  wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (socket) => {
    serverSockets.push(socket);
  });
  server = http.createServer((req, res) => {
    if (req.url?.startsWith("/json/list")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(discoveryBody);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const ws of serverSockets) {
    try {
      ws.terminate();
    } catch {
      // Ignore
    }
  }
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  wss.close();
});

beforeEach(() => {
  discoveryBody = "[]";
  serverSockets = [];
});

function okDiscovery(): string {
  return JSON.stringify([
    { type: "page", title: "no-url-target" },
    { type: "page", title: "main", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/debug` },
  ]);
}

describe("escapeRegexSpecialChars", () => {
  it("escapes regex metacharacters", () => {
    expect(escapeRegexSpecialChars("a.b*c?d[e]f{g}")).toBe("a\\.b\\*c\\?d\\[e\\]f\\{g\\}");
    expect(escapeRegexSpecialChars("plain-string-1_2")).toBe("plain-string-1_2");
    expect(escapeRegexSpecialChars("x(y)z|w\\v")).toBe("x\\(y\\)z\\|w\\\\v");
    expect(escapeRegexSpecialChars("^$+")).toBe("\\^\\$\\+");
  });
});

describe("CdpTransport discovery", () => {
  it("connects via discovery and upgrades the websocket", async () => {
    discoveryBody = okDiscovery();
    const transport = new CdpTransport("127.0.0.1", port, 5000);
    await transport.connect(0);
    expect(transport.isConnected()).toBe(true);
    await transport.close();
    expect(transport.isConnected()).toBe(false);
  });

  it("is not connected before connect()", () => {
    const transport = new CdpTransport("127.0.0.1", port, 5000);
    expect(transport.isConnected()).toBe(false);
  });

  it("rejects when no debuggable target exists (retries exhausted)", async () => {
    discoveryBody = JSON.stringify([{ type: "page" }]);
    const transport = new CdpTransport("127.0.0.1", port, 1000);
    await expect(transport.connect(0)).rejects.toThrow(APIError);
    expect(transport.isConnected()).toBe(false);
  });

  it("rejects on malformed discovery JSON", async () => {
    discoveryBody = "not-json{";
    const transport = new CdpTransport("127.0.0.1", port, 1000);
    await expect(transport.connect(0)).rejects.toThrow(/Invalid discovery response/);
  });

  it("rejects when the discovery endpoint is unreachable", async () => {
    const transport = new CdpTransport("127.0.0.1", 1, 300);
    await expect(transport.connect(0)).rejects.toThrow(/Failed to reach inspector discovery endpoint/);
  });

  it("retries discovery until the target appears", async () => {
    // Start with an empty list, then serve a valid target after 700ms
    // (retry interval is 500ms, so the second attempt succeeds).
    discoveryBody = "[]";
    const transport = new CdpTransport("127.0.0.1", port, 2000);
    const timer = setTimeout(() => {
      discoveryBody = okDiscovery();
    }, 700);
    try {
      await transport.connect(2);
      expect(transport.isConnected()).toBe(true);
    } finally {
      clearTimeout(timer);
      await transport.close();
    }
  });
});

describe("CdpTransport request/response", () => {
  let transport: CdpTransport;

  beforeEach(async () => {
    discoveryBody = okDiscovery();
    transport = new CdpTransport("127.0.0.1", port, 5000);
    await transport.connect(0);
  });

  afterEach(async () => {
    await transport.close();
  });

  it("send() resolves with the matching response result", async () => {
    const serverSocket = serverSockets[0]!;
    serverSocket.on("message", (data) => {
      const msg = JSON.parse(String(data)) as { id: number };
      serverSocket.send(JSON.stringify({ id: msg.id, result: { scriptCount: 3 } }));
    });
    const result = await transport.send("Runtime.evaluate", { expression: "1" });
    expect(result).toEqual({ scriptCount: 3 });
  });

  it("send() rejects with CommandError on CDP error responses", async () => {
    const serverSocket = serverSockets[0]!;
    serverSocket.on("message", (data) => {
      const msg = JSON.parse(String(data)) as { id: number };
      serverSocket.send(JSON.stringify({ id: msg.id, error: { code: -32601, message: "Method not found" } }));
    });
    await expect(transport.send("Nope.method")).rejects.toThrow(/Method not found/);
  });

  it("send() rejects when not connected", async () => {
    const fresh = new CdpTransport("127.0.0.1", port, 500);
    await expect(fresh.send("Debugger.enable")).rejects.toThrow(/Not connected to the CDP inspector/);
  });

  it("send() times out when the server never replies", async () => {
    const slow = new CdpTransport("127.0.0.1", port, 120);
    discoveryBody = okDiscovery();
    await slow.connect(0);
    await expect(slow.send("Debugger.pause")).rejects.toThrow(/timed out after 120ms/);
    await slow.close();
  });

  it("resolves an empty object when the response has no result", async () => {
    const serverSocket = serverSockets[0]!;
    serverSocket.on("message", (data) => {
      const msg = JSON.parse(String(data)) as { id: number };
      serverSocket.send(JSON.stringify({ id: msg.id }));
    });
    const result = await transport.send("Debugger.enable");
    expect(result).toEqual({});
  });

  it("ignores responses for unknown ids", async () => {
    const serverSocket = serverSockets[0]!;
    serverSocket.send(JSON.stringify({ id: 9999, result: { stale: true } }));
    // Still functional afterwards
    serverSocket.on("message", (data) => {
      const msg = JSON.parse(String(data)) as { id: number };
      serverSocket.send(JSON.stringify({ id: msg.id, result: { ok: true } }));
    });
    const result = await transport.send("Ping");
    expect(result).toEqual({ ok: true });
  });

  it("sendIgnoreErrors() swallows failures", async () => {
    const fresh = new CdpTransport("127.0.0.1", port, 200);
    expect(() => fresh.sendIgnoreErrors("Debugger.resume")).not.toThrow();
  });
});

describe("CdpTransport events", () => {
  let transport: CdpTransport;

  beforeEach(async () => {
    discoveryBody = okDiscovery();
    transport = new CdpTransport("127.0.0.1", port, 5000);
    await transport.connect(0);
  });

  afterEach(async () => {
    await transport.close();
  });

  it("dispatches events to registered handlers", async () => {
    const handler = vi.fn();
    transport.onEvent("Debugger.paused", handler);
    const serverSocket = serverSockets[0]!;
    serverSocket.send(JSON.stringify({ method: "Debugger.paused", params: { callFrameId: "f1" } }));
    await new Promise((r) => setTimeout(r, 50));
    expect(handler).toHaveBeenCalledWith({ callFrameId: "f1" });
  });

  it("passes empty params when an event carries none", async () => {
    const handler = vi.fn();
    transport.onEvent("Runtime.consoleAPICalled", handler);
    const serverSocket = serverSockets[0]!;
    serverSocket.send(JSON.stringify({ method: "Runtime.consoleAPICalled" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(handler).toHaveBeenCalledWith({});
  });

  it("ignores events without handlers", async () => {
    const serverSocket = serverSockets[0]!;
    serverSocket.send(JSON.stringify({ method: "Unknown.event", params: {} }));
    await new Promise((r) => setTimeout(r, 20));
    expect(transport.isConnected()).toBe(true);
  });
});

describe("CdpTransport close semantics", () => {
  it("rejects pending requests when the connection drops", async () => {
    discoveryBody = okDiscovery();
    const transport = new CdpTransport("127.0.0.1", port, 5000);
    await transport.connect(0);
    const serverSocket = serverSockets[0]!;
    // Attach the rejection assertion before killing the socket so the
    // promise never sits unhandled.
    const pending = expect(transport.send("Debugger.enable")).rejects.toThrow(
      /Connection closed/,
    );
    serverSocket.terminate();
    await pending;
  });

  it("rejects in-flight requests when close() is called", async () => {
    discoveryBody = okDiscovery();
    const transport = new CdpTransport("127.0.0.1", port, 5000);
    await transport.connect(0);
    const pending = expect(transport.send("Debugger.enable")).rejects.toThrow(
      /Connection closed/,
    );
    await transport.close();
    await pending;
  });

  it("close() is a no-op when never connected", async () => {
    const transport = new CdpTransport("127.0.0.1", port, 500);
    await expect(transport.close()).resolves.toBeUndefined();
  });

  it("connect() is idempotent while already connected", async () => {
    discoveryBody = okDiscovery();
    const transport = new CdpTransport("127.0.0.1", port, 5000);
    await transport.connect(0);
    await expect(transport.connect(0)).resolves.toBeUndefined();
    expect(transport.isConnected()).toBe(true);
    await transport.close();
  });
});
