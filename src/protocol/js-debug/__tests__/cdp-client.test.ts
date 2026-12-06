/**
 * Unit tests for the CDP debug client (src/protocol/js-debug/cdp-client.ts)
 *
 * Drives the main DebugProtocol path against a local fake Node inspector:
 * an HTTP + WebSocket server that answers CDP commands and can push
 * Debugger/Runtime/Log events.
 */

import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket as WsServerSocket } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { APIError } from "../../errors.js";
import { CdpDebugClient } from "../cdp-client.js";
import type { DebugConfig } from "../../../types/config.js";

// ---------------------------------------------------------------------------
// Fake inspector server
// ---------------------------------------------------------------------------

let server: http.Server;
let wss: WebSocketServer;
let port = 0;
let serverSockets: WsServerSocket[] = [];

interface SentCommand {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

let received: SentCommand[] = [];
/** Per-command response overrides, keyed by CDP method */
let responses = new Map<string, (params: Record<string, unknown>) => Record<string, unknown>>();

function respond(method: string, params: Record<string, unknown>): Record<string, unknown> {
  const override = responses.get(method);
  if (override) return override(params);
  switch (method) {
    case "Runtime.enable":
    case "Log.enable":
    case "Debugger.enable":
    case "Debugger.pause":
    case "Debugger.resume":
    case "Debugger.stepInto":
    case "Debugger.stepOver":
    case "Debugger.stepOut":
    case "Debugger.removeBreakpoint":
    case "Debugger.setPauseOnExceptions":
    case "Runtime.callFunctionOn":
      return {};
    case "Debugger.setBreakpointByUrl":
      return { breakpointId: `cdp-${received.filter((c) => c.method === "Debugger.setBreakpointByUrl").length}` };
    case "Runtime.evaluate":
      return { result: { type: "string", value: "v22.11.0" } };
    case "Debugger.evaluateOnCallFrame":
      return { result: { type: "boolean", value: true } };
    case "Runtime.getProperties":
      return {
        result: [
          { name: "count", value: { type: "number", value: 5 } },
          { name: "label", value: { type: "string", value: "hello" } },
          { name: "child", value: { type: "object", description: "Child", objectId: "obj-9" } },
          { name: "nothing", value: { type: "object", subtype: "null", value: null } },
          { name: "__internal", value: { type: "number", value: 1 } },
        ],
      };
    default:
      return {};
  }
}

beforeAll(async () => {
  wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (socket) => {
    serverSockets.push(socket);
    socket.on("message", (data) => {
      const msg = JSON.parse(String(data)) as SentCommand;
      received.push(msg);
      const reply = respond(msg.method, msg.params ?? {});
      // Error replies are passed through unwrapped so the client rejects
      const payload =
        reply["error"] !== undefined ? { id: msg.id, error: reply["error"] } : { id: msg.id, result: reply };
      socket.send(JSON.stringify(payload));
    });
  });
  server = http.createServer((req, res) => {
    if (req.url?.startsWith("/json/list")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ type: "node", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/debug` }]));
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
  for (const ws of wss.clients) {
    try {
      ws.terminate();
    } catch {
      // Ignore
    }
  }
  for (const ws of serverSockets) {
    try {
      ws.terminate();
    } catch {
      // Ignore
    }
  }
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  wss.close();
});

beforeEach(() => {
  received = [];
  responses = new Map();
  serverSockets = [];
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Temp script used for breakpoint URL resolution */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-client-test-"));
const scriptPath = path.join(tmpDir, "app.js");
fs.writeFileSync(scriptPath, "console.log('x');\n");

function makeConfig(extra: Record<string, unknown> = {}): DebugConfig {
  return {
    protocol: "js-debug",
    host: "127.0.0.1",
    port,
    timeout: 5000,
    ...extra,
  } as DebugConfig;
}

async function makeConnectedClient(extra: Record<string, unknown> = {}): Promise<CdpDebugClient> {
  const client = new CdpDebugClient(makeConfig(extra));
  await client.connect();
  return client;
}

/** Push a raw CDP event to the most recent server-side socket */
function pushEvent(method: string, params: Record<string, unknown>): void {
  const socket = serverSockets[serverSockets.length - 1]!;
  socket.send(JSON.stringify({ method, params }));
}

function callFrames(): Array<Record<string, unknown>> {
  return [
    {
      callFrameId: "frame-0",
      functionName: "main",
      location: { scriptId: "s1", lineNumber: 9, columnNumber: 0 },
      scopeChain: [
        { type: "local", object: { type: "object", objectId: "scope-1" } },
      ],
    },
    {
      callFrameId: "frame-1",
      functionName: "handler",
      location: { scriptId: "s2", lineNumber: 19, columnNumber: 4 },
    },
  ];
}

async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 80));
}

afterEach(async () => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("CdpDebugClient lifecycle", () => {
  it("connects and enables Runtime and Debugger domains (attach mode)", async () => {
    const client = await makeConnectedClient();
    expect(client.isConnected()).toBe(true);
    expect(client.protocolName()).toBe("js-debug");
    expect(client.supportedLanguages()).toEqual(["javascript", "typescript"]);
    const methods = received.map((c) => c.method);
    expect(methods).toContain("Runtime.enable");
    expect(methods).toContain("Debugger.enable");
    // Attach sessions do not schedule the entry pause
    expect(methods).not.toContain("Debugger.pause");
    await client.close();
    expect(client.isConnected()).toBe(false);
    expect(received.map((c) => c.method)).toContain("Debugger.disable");
  });

  it("schedules an entry pause for launch sessions", async () => {
    const client = await makeConnectedClient({ program: scriptPath });
    await flush();
    expect(received.map((c) => c.method)).toContain("Debugger.pause");
    await client.close();
  });

  it("skips the entry pause when entryPause is false", async () => {
    const client = await makeConnectedClient({ program: scriptPath, entryPause: false });
    await flush();
    expect(received.map((c) => c.method)).not.toContain("Debugger.pause");
    await client.close();
  });

  it("rejects commands before connect", async () => {
    const client = new CdpDebugClient(makeConfig());
    await expect(client.suspend()).rejects.toThrow(/Not connected/);
    await expect(client.resume()).rejects.toThrow(/Not connected/);
    await expect(client.stepOver("1")).rejects.toThrow(/Not connected/);
    await expect(client.setBreakpoint("a.js:1")).rejects.toThrow(/Not connected/);
    await expect(client.jsEval("1+1")).rejects.toThrow(/Not connected/);
  });

  it("fails connect when discovery has no target", async () => {
    const client = new CdpDebugClient(makeConfig({ port: 1 }));
    await expect(client.connect()).rejects.toThrow(APIError);
    expect(client.isConnected()).toBe(false);
  });
});

describe("CdpDebugClient metadata", () => {
  it("version() exposes the probed node version", async () => {
    const client = await makeConnectedClient();
    await flush(); // wait for the async version probe
    const v = await client.version();
    expect(v.protocolVersion).toBe("CDP 1.3");
    expect(v.runtimeName).toBe("node");
    expect(v.runtimeVersion).toBe("v22.11.0");
    await client.close();
  });

  it("version() reports N/A before the probe resolves", async () => {
    const client = new CdpDebugClient(makeConfig());
    const v = await client.version();
    expect(v.runtimeVersion).toBe("N/A");
  });

  it("capabilities() advertises the supported surface", async () => {
    const client = await makeConnectedClient();
    const caps = await client.capabilities();
    expect(caps.supportsBreakpoints).toBe(true);
    expect(caps.supportsEvents).toBe(true);
    expect(caps.supportsWatchMode).toBe(false);
    await client.close();
  });

  it("getTargetMetadata() counts parsed scripts", async () => {
    const client = await makeConnectedClient();
    pushEvent("Debugger.scriptParsed", { scriptId: "s1", url: "file:///app/main.js" });
    await flush();
    const meta = await client.getTargetMetadata();
    expect(meta.executable).toBe("node");
    expect(meta.numModules).toBe(1);
    await client.close();
  });

  it("supportsFeature() matches the documented set", async () => {
    const client = new CdpDebugClient(makeConfig());
    expect(client.supportsFeature("eval")).toBe(true);
    expect(client.supportsFeature("expandVariable")).toBe(true);
    expect(client.supportsFeature("watchMode")).toBe(false);
  });
});

describe("CdpDebugClient paused state and stack", () => {
  it("threads() reports running before any pause", async () => {
    const client = await makeConnectedClient();
    const threads = await client.threads();
    expect(threads).toHaveLength(1);
    expect(threads[0]?.name).toBe("MainThread");
    expect(threads[0]?.isSuspended).toBe(false);
    await client.close();
  });

  it("maps a Debugger.paused event into stack frames and suspended threads", async () => {
    const client = await makeConnectedClient();
    pushEvent("Debugger.scriptParsed", { scriptId: "s1", url: `file://${scriptPath}` });
    pushEvent("Debugger.paused", { reason: "other", callFrames: callFrames(), hitBreakpoints: ["cdp-0"] });
    await flush();

    const threads = await client.threads();
    expect(threads[0]?.isSuspended).toBe(true);
    expect(await client.threadState("1")).toBe("suspended");

    const frames = await client.stack("1");
    expect(frames).toHaveLength(2);
    expect(frames[0]?.method).toBe("main");
    expect(frames[0]?.line).toBe(10); // CDP is zero-based
    expect(frames[0]?.location).toContain("app.js:10");
    expect(frames[1]?.method).toBe("handler");
    expect(frames[1]?.location).toBe("unknown:20"); // script not parsed
    await client.close();
  });

  it("classifies stops: hitBreakpoints as breakpoint, exception reason, expected pause", async () => {
    const client = await makeConnectedClient();

    pushEvent("Debugger.paused", { reason: "other", callFrames: callFrames(), hitBreakpoints: ["cdp-x"] });
    await flush();
    let evt = await client.waitForEvent(500);
    expect(evt?.type).toBe("breakpoint");
    pushEvent("Debugger.resumed", {});
    await flush();
    client.drainEvents(); // drop the "state" event from the resume

    pushEvent("Debugger.paused", { reason: "exception", callFrames: [], data: { description: "Boom", subtype: "error" } });
    await flush();
    evt = await client.waitForEvent(500);
    expect(evt?.type).toBe("exception");
    const info = await client.exceptionInfo("1");
    expect(info.description).toBe("Boom");
    expect(info.details?.typeName).toBe("error");
    pushEvent("Debugger.resumed", {});
    await flush();
    client.drainEvents();

    pushEvent("Debugger.paused", { reason: "step", callFrames: [] });
    await flush();
    evt = await client.waitForEvent(500);
    expect(evt?.type).toBe("step");
    pushEvent("Debugger.resumed", {});
    await flush();
    client.drainEvents();

    pushEvent("Debugger.paused", { reason: "other", callFrames: [] });
    await flush();
    evt = await client.waitForEvent(500);
    expect(evt?.type).toBe("stopped");
    await client.close();
  });
});

describe("CdpDebugClient execution control", () => {
  it("suspend() sends Debugger.pause once and resumes clears the pause", async () => {
    const client = await makeConnectedClient();
    await client.suspend();
    expect(received.filter((c) => c.method === "Debugger.pause")).toHaveLength(1);

    pushEvent("Debugger.paused", { reason: "other", callFrames: [] });
    await flush();
    // Already paused: no second pause command
    await client.suspend();
    expect(received.filter((c) => c.method === "Debugger.pause")).toHaveLength(1);

    await client.resume();
    expect(received.filter((c) => c.method === "Debugger.resume")).toHaveLength(1);
    expect(await client.threadState("1")).toBe("running");
    // Resume while running is a no-op
    await client.resume();
    expect(received.filter((c) => c.method === "Debugger.resume")).toHaveLength(1);
    await client.close();
  });

  it("steps require a paused target", async () => {
    const client = await makeConnectedClient();
    await expect(client.stepOver("1")).rejects.toThrow(/Cannot step while the target is running/);
    pushEvent("Debugger.paused", { reason: "other", callFrames: [] });
    await flush();
    await client.stepInto("1");
    await client.stepOver("1");
    await client.stepOut("1");
    const methods = received.map((c) => c.method);
    expect(methods).toContain("Debugger.stepInto");
    expect(methods).toContain("Debugger.stepOver");
    expect(methods).toContain("Debugger.stepOut");
    await client.close();
  });
});

describe("CdpDebugClient breakpoints", () => {
  it("setBreakpoint() sends setBreakpointByUrl with a zero-based line", async () => {
    const client = await makeConnectedClient();
    const bpId = await client.setBreakpoint(`${scriptPath}:42`);
    expect(bpId).toBe("bp_1");
    const cmd = received.find((c) => c.method === "Debugger.setBreakpointByUrl");
    expect(cmd?.params["lineNumber"]).toBe(41);
    const urlRegex = String(cmd?.params["urlRegex"]);
    expect(urlRegex.startsWith("^file://")).toBe(true);
    expect(urlRegex.endsWith("$")).toBe(true);
    expect((await client.breakpoints())[0]?.location).toBe(`${scriptPath}:42`);
    await client.close();
  });

  it("records hit-count and condition bookkeeping", async () => {
    const client = await makeConnectedClient();
    await client.setBreakpoint(`${scriptPath}:10`, "x > 1", "line", 3);
    const bp = (await client.breakpoints())[0];
    expect(bp?.hitCondition).toBe("=3");
    expect(bp?.condition).toBe("x > 1");
    // The condition stays client-side and is not forwarded to CDP
    const cmd = received.find((c) => c.method === "Debugger.setBreakpointByUrl");
    expect(cmd?.params["condition"]).toBeUndefined();
    await client.close();
  });

  it("setBreakpoint(exception) manages pause-on-exceptions state", async () => {
    const client = await makeConnectedClient();
    const id = await client.setBreakpoint("uncaught", undefined, "exception");
    expect(id).toBe("exception_bp_1");
    const pauseStates = () =>
      received.filter((c) => c.method === "Debugger.setPauseOnExceptions").map((c) => c.params["state"]);
    expect(pauseStates()[1]).toBe("uncaught"); // [0] is the connect-time "none"

    await client.setBreakpoint("all", undefined, "exception");
    expect(pauseStates()[2]).toBe("all");

    await client.removeBreakpoint(id);
    // connect() applies "none" first; removing the "uncaught" breakpoint
    // keeps the remaining "all" filter (per-breakpoint filter tracking)
    const states = received
      .filter((c) => c.method === "Debugger.setPauseOnExceptions")
      .map((c) => c.params["state"]);
    expect(states).toEqual(["none", "uncaught", "all", "all"]);
    await client.close();
  });

  it("disable/enable of exception breakpoints re-syncs remaining filters", async () => {
    const client = await makeConnectedClient();
    const allId = await client.setBreakpoint("all", undefined, "exception");
    const uncaughtId = await client.setBreakpoint("uncaught", undefined, "exception");
    const states = () =>
      received
        .filter((c) => c.method === "Debugger.setPauseOnExceptions")
        .map((c) => c.params["state"]);

    // Disabling the "all" breakpoint leaves the "uncaught" filter active
    await client.disableBreakpoint(allId);
    expect(states().at(-1)).toBe("uncaught");
    // Re-enabling restores "all"
    await client.enableBreakpoint(allId);
    expect(states().at(-1)).toBe("all");
    // Removing both drops back to "none"
    await client.removeBreakpoint(allId);
    expect(states().at(-1)).toBe("uncaught");
    await client.removeBreakpoint(uncaughtId);
    expect(states().at(-1)).toBe("none");
    expect(uncaughtId).not.toBe(allId);
    await client.close();
  });

  it("removeBreakpoint() deletes the CDP breakpoint", async () => {
    const client = await makeConnectedClient();
    const id = await client.setBreakpoint(`${scriptPath}:1`);
    await client.removeBreakpoint(id);
    expect(received.find((c) => c.method === "Debugger.removeBreakpoint")?.params["breakpointId"]).toBeDefined();
    expect(await client.breakpoints()).toEqual([]);
    await client.close();
  });

  it("enable/disable toggles the breakpoint flag", async () => {
    const client = await makeConnectedClient();
    const id = await client.setBreakpoint(`${scriptPath}:5`);
    await client.disableBreakpoint(id);
    expect((await client.breakpoints())[0]?.enabled).toBe(false);
    expect(received.filter((c) => c.method === "Debugger.removeBreakpoint")).toHaveLength(1);

    // Fixed quirk: enable() re-creates the CDP breakpoint from the recorded
    // location and no longer pollutes the exception-filter state.
    await client.enableBreakpoint(id);
    expect((await client.breakpoints())[0]?.enabled).toBe(true);
    expect(received.filter((c) => c.method === "Debugger.setBreakpointByUrl")).toHaveLength(2);
    expect(received.filter((c) => c.method === "Debugger.setPauseOnExceptions")).toHaveLength(1);
    await client.close();
  });

  it("enable/disable/getBreakpointInfo reject unknown ids", async () => {
    const client = await makeConnectedClient();
    await expect(client.enableBreakpoint("nope")).rejects.toThrow(/not found/);
    await expect(client.disableBreakpoint("nope")).rejects.toThrow(/not found/);
    await expect(client.getBreakpointInfo("nope")).rejects.toThrow(/not found/);
    await client.close();
  });

  it("clearBreakpoints() removes everything including exception filters", async () => {
    const client = await makeConnectedClient();
    await client.setBreakpoint(`${scriptPath}:1`);
    await client.setBreakpoint("all", undefined, "exception");
    await client.clearBreakpoints();
    expect(await client.breakpoints()).toEqual([]);
    const states = received
      .filter((c) => c.method === "Debugger.setPauseOnExceptions")
      .map((c) => c.params["state"]);
    expect(states.at(-1)).toBe("none");
    await client.close();
  });

  it("auto-resumes until the target hit count is reached", async () => {
    const client = await makeConnectedClient();
    const bpId = await client.setBreakpoint(`${scriptPath}:10`, undefined, "line", 2);
    const bp = (client as unknown as { breakpointMap: Map<string, { cdpId: string; hitCount: number }> }).breakpointMap.get(bpId);
    const cdpId = bp?.cdpId ?? "";

    // First hit: below the target count, the client resumes automatically
    pushEvent("Debugger.paused", { reason: "other", callFrames: callFrames(), hitBreakpoints: [cdpId] });
    await flush();
    expect(bp?.hitCount).toBe(1);
    expect(received.filter((c) => c.method === "Debugger.resume")).toHaveLength(1);

    // Second hit: reaches the target count, the client stops
    pushEvent("Debugger.paused", { reason: "other", callFrames: callFrames(), hitBreakpoints: [cdpId] });
    await flush();
    expect(bp?.hitCount).toBe(2);
    const evt = await client.waitForEvent(500);
    expect(evt?.type).toBe("breakpoint");
    expect((await client.breakpoints())[0]?.hitCount).toBe(2);
    await client.close();
  });

  it("auto-resumes when a client-side condition is not satisfied", async () => {
    const client = await makeConnectedClient();
    const condId = await client.setBreakpoint(`${scriptPath}:10`, "x > 100");
    const condCdpId = (client as unknown as { breakpointMap: Map<string, { cdpId: string }> }).breakpointMap.get(condId)?.cdpId ?? "";
    responses.set("Debugger.evaluateOnCallFrame", () => ({ result: { type: "boolean", value: false } }));

    pushEvent("Debugger.paused", { reason: "other", callFrames: callFrames(), hitBreakpoints: [condCdpId] });
    await flush();
    expect(received.find((c) => c.method === "Debugger.evaluateOnCallFrame")?.params["expression"]).toBe("x > 100");
    expect(received.filter((c) => c.method === "Debugger.resume")).toHaveLength(1);
    // The suppressed pause never reaches the event queue
    expect(await client.waitForEvent(120)).toBeNull();
    await client.close();
  });

  it("fails open when condition evaluation errors", async () => {
    const client = await makeConnectedClient();
    const failId = await client.setBreakpoint(`${scriptPath}:10`, "broken(");
    const failCdpId = (client as unknown as { breakpointMap: Map<string, { cdpId: string }> }).breakpointMap.get(failId)?.cdpId ?? "";
    responses.set("Debugger.evaluateOnCallFrame", () => ({ error: { code: -32000, message: "syntax" } }));

    pushEvent("Debugger.paused", { reason: "other", callFrames: callFrames(), hitBreakpoints: [failCdpId] });
    await flush();
    const evt = await client.waitForEvent(500);
    expect(evt?.type).toBe("breakpoint");
    await client.close();
  });
});

describe("CdpDebugClient variables and evaluation", () => {
  it("locals() reads the local scope via Runtime.getProperties", async () => {
    const client = await makeConnectedClient();
    pushEvent("Debugger.paused", { reason: "other", callFrames: callFrames() });
    await flush();
    const vars = await client.locals("1", 0);
    expect(vars.map((v) => v.name)).toEqual(["count", "label", "child", "nothing"]);
    expect(vars[0]).toMatchObject({ value: 5, type: "number", isPrimitive: true });
    expect(vars[2]).toMatchObject({ value: "Child", type: "object", isPrimitive: false, objectId: "obj-9" });
    expect(vars[3]).toMatchObject({ value: null, isNull: true, isPrimitive: true });
    // Out-of-range frame yields no variables
    expect(await client.locals("1", 5)).toEqual([]);
    await client.close();
  });

  it("fields() rejects empty ids and reads properties otherwise", async () => {
    const client = await makeConnectedClient();
    expect(await client.fields("0")).toEqual([]);
    const vars = await client.fields("obj-1");
    expect(vars.length).toBeGreaterThan(0);
    await client.close();
  });

  it("eval() evaluates on the paused frame", async () => {
    const client = await makeConnectedClient();
    await expect(client.eval("1+1", "1", 0)).rejects.toThrow(/No paused call frame/);
    pushEvent("Debugger.paused", { reason: "other", callFrames: callFrames() });
    await flush();
    responses.set("Debugger.evaluateOnCallFrame", () => ({ result: { type: "string", description: "'abc'", value: "abc" } }));
    const result = await client.eval("str", "1", 0);
    expect(result.value).toBe("'abc'");
    expect(result.type).toBe("string");
    await client.close();
  });

  it("jsEval() uses Runtime.evaluate and returns the raw description", async () => {
    const client = await makeConnectedClient();
    responses.set("Runtime.evaluate", () => ({ result: { type: "object", description: "Object", objectId: "o1" } }));
    const out = await client.jsEval("({})");
    expect(out.result).toBe("Object");
    expect(out.type).toBe("object");
    await client.close();
  });

  it("setField() rejects invalid ids and forwards callFunctionOn", async () => {
    const client = await makeConnectedClient();
    await expect(client.setField("0", "a", 1)).rejects.toThrow(/valid object id/);
    await client.setField("obj-1", "count", 9);
    const cmd = received.find((c) => c.method === "Runtime.callFunctionOn");
    expect(cmd?.params["objectId"]).toBe("obj-1");
    await client.close();
  });

  it("expandVariable() expands nested objects to the requested depth", async () => {
    const client = await makeConnectedClient();
    responses.set("Runtime.getProperties", (params) => {
      if (params["objectId"] === "obj-9") {
        return { result: [{ name: "leaf", value: { type: "number", value: 7 } }] };
      }
      return {
        result: [
          { name: "count", value: { type: "number", value: 5 } },
          { name: "child", value: { type: "object", description: "Child", objectId: "obj-9" } },
        ],
      };
    });
    const vars = await client.expandVariable("obj-1", 2);
    const child = vars.find((v) => v.name === "child");
    expect(child?.objectId).toBe("obj-9");
    expect(child?.children).toBeDefined();
    // The second level only carries primitives
    expect(child?.children?.every((c) => c.isPrimitive)).toBe(true);
    await client.close();
  });

  it("getRuntimeInfo() falls back to unknown when evaluation fails", async () => {
    const client = await makeConnectedClient();
    responses.set("Runtime.evaluate", () => ({ error: { code: -32000, message: "boom" } }));
    const info = await client.getRuntimeInfo();
    expect(info.runtime).toBe("unknown");
    expect(info.version).toBe("unknown");
    await client.close();
  });
});

describe("CdpDebugClient output handling", () => {
  it("turns console output into output events", async () => {
    const client = await makeConnectedClient();
    pushEvent("Runtime.consoleAPICalled", { args: [{ description: "hello" }, { value: 42 }] });
    await flush();
    const evt = await client.waitForEvent(500);
    expect(evt?.type).toBe("output");
    expect(evt?.stream).toBe("stdout");
    expect(evt?.data).toEqual(["hello 42"]);
    await client.close();
  });

  it("routes Log entries by source and dedupes cross-domain echoes", async () => {
    const client = await makeConnectedClient();
    pushEvent("Log.entryAdded", { entry: { source: "console", text: "boom!", level: "info" } });
    // The same text mirrored through Runtime must be suppressed
    pushEvent("Runtime.consoleAPICalled", { args: [{ description: "boom!" }] });
    await flush();
    const events = client.drainEvents().filter((e) => e.type === "output");
    expect(events).toHaveLength(1);
    expect(events[0]?.stream).toBe("stdout");
    expect(events[0]?.data).toEqual(["boom!"]);
    await client.close();
  });

  it("waitForStopEvent() skips output while preserving order", async () => {
    const client = await makeConnectedClient();
    pushEvent("Runtime.consoleAPICalled", { args: [{ description: "noise" }] });
    pushEvent("Debugger.paused", { reason: "breakpoint", callFrames: [] });
    pushEvent("Runtime.consoleAPICalled", { args: [{ description: "later" }] });
    await flush();
    const stop = await client.waitForStopEvent(1000);
    expect(stop?.type).toBe("breakpoint");
    // Skipped output events come back before the stop event
    const drained = client.drainEvents();
    expect(drained[0]?.type).toBe("output");
    expect(drained[0]?.data).toEqual(["noise"]);
    await client.close();
  });

  it("waitForEvent() returns null on timeout and queued events first", async () => {
    const client = await makeConnectedClient();
    expect(await client.waitForEvent(120)).toBeNull();
    pushEvent("Debugger.resumed", {});
    await flush();
    expect((await client.waitForEvent(200))?.type).toBe("state");
    await client.close();
  });
});
