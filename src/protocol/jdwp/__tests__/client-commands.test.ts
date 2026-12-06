/**
 * Unit tests for the JDWP client command pipeline (src/protocol/jdwp/client.ts)
 *
 * Drives the full main path against a local fake JVM: a TCP server that
 * performs the JDWP handshake, answers command packets per the JDWP wire
 * format and can push Composite event packets. No real JVM is required.
 */

import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { JDWPClient } from "../client.js";
import { APIError } from "../../errors.js";

// ---------------------------------------------------------------------------
// Fake JVM server
// ---------------------------------------------------------------------------

interface CmdRecord {
  id: number;
  commandSet: number;
  command: number;
  data: Buffer;
}

type CommandHandler = (
  cmd: CmdRecord,
) => { errorCode?: number; data?: Buffer };

let server: net.Server;
let port = 0;
const clientSockets: net.Socket[] = [];

/** Commands received since last reset (handshake not included) */
let receivedCommands: CmdRecord[] = [];

/** Overrides for specific (commandSet, command) replies */
let overrides = new Map<string, CommandHandler>();

/** threadStatus/suspendStatus returned by ThreadReference.Status */
let fakeSuspendStatus = 0;

function makeReply(id: number, errorCode: number, data: Buffer): Buffer {
  const length = 11 + data.length;
  const packet = Buffer.alloc(length);
  packet.writeUInt32BE(length, 0);
  packet.writeUInt32BE(id, 4);
  packet[8] = 0x80;
  packet.writeUInt16BE(errorCode, 9);
  data.copy(packet, 11);
  return packet;
}

function makeCommandPacket(
  id: number,
  commandSet: number,
  command: number,
  data: Buffer,
): Buffer {
  const length = 11 + data.length;
  const packet = Buffer.alloc(length);
  packet.writeUInt32BE(length, 0);
  packet.writeUInt32BE(id, 4);
  packet[8] = 0x00;
  packet[9] = commandSet;
  packet[10] = command;
  data.copy(packet, 11);
  return packet;
}

function encodeStr(s: string): Buffer {
  const body = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  return Buffer.concat([len, body]);
}

const THREAD_A = 0x1000;
const THREAD_B = 0x1001;

function handleCommand(cmd: CmdRecord): { errorCode?: number; data?: Buffer } {
  const key = `${cmd.commandSet}:${cmd.command}`;
  const override = overrides.get(key);
  if (override) {
    return override(cmd);
  }
  switch (key) {
    case "1:7": // VirtualMachine/IDSizes
      return { data: int32(8, 8, 8, 8, 8) };
    case "1:1": {
      // VirtualMachine/Version
      return {
        data: Buffer.concat([
          encodeStr("OpenJDK Debug Server"),
          int32(8, 0),
          encodeStr("25.0.1"),
          encodeStr("OpenJDK 64-Bit Server VM"),
        ]),
      };
    }
    case "1:4": {
      // VirtualMachine/AllThreads: count + threadIDs (objectIDSize = 8 bytes each)
      const ids = Buffer.alloc(16);
      ids.writeBigUInt64BE(BigInt(THREAD_A), 0);
      ids.writeBigUInt64BE(BigInt(THREAD_B), 8);
      return { data: Buffer.concat([int32(2), ids]) };
    }
    case "1:8": // VirtualMachine/Suspend
    case "1:9": // VirtualMachine/Resume
    case "11:2": // ThreadReference/Suspend
    case "11:3": // ThreadReference/Resume
      return { data: Buffer.alloc(0) };
    case "11:1": {
      // ThreadReference/Name
      const threadId = cmd.data.readBigUInt64BE(0);
      return { data: encodeStr(threadId === BigInt(THREAD_A) ? "main" : "worker-1") };
    }
    case "11:4": {
      // ThreadReference/Status: threadStatus + suspendStatus
      return { data: int32(1, fakeSuspendStatus) };
    }
    default:
      return { errorCode: 99 };
  }
}

function int32(...values: number[]): Buffer {
  const buf = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => buf.writeUInt32BE(v >>> 0, i * 4));
  return buf;
}

/** Build a Composite event packet payload (parseEvent wire format) */
function compositeEventPayload(
  kind: number,
  requestID: number,
  threadID: number,
): Buffer {
  // suspendPolicy byte + eventCount int + eventKind byte + requestID int + threadID (8B)
  const data = Buffer.alloc(1 + 4 + 1 + 4 + 8);
  let off = 0;
  data.writeUInt8(2, off); off += 1; // SuspendPolicy.ALL
  data.writeUInt32BE(1, off); off += 4; // one event
  data.writeUInt8(kind, off); off += 1;
  data.writeUInt32BE(requestID, off); off += 4;
  data.writeBigUInt64BE(BigInt(threadID), off);
  return data;
}

beforeAll(async () => {
  server = net.createServer((socket) => {
    clientSockets.push(socket);
    let buffer = Buffer.alloc(0);
    let handshakeDone = false;
    let handshakeBuf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      processBuffer();
    });
    function processBuffer(): void {
      if (!handshakeDone) {
        handshakeBuf = Buffer.concat([handshakeBuf, buffer]);
        buffer = Buffer.alloc(0);
        const HS = "JDWP-Handshake";
        if (handshakeBuf.length >= HS.length) {
          handshakeDone = true;
          socket.write(Buffer.from(HS, "utf8"));
          // Process the remainder after the handshake string
          const rest = handshakeBuf.subarray(HS.length);
          handshakeBuf = Buffer.alloc(0);
          if (rest.length > 0) {
            buffer = Buffer.concat([rest, buffer]);
          }
          processBuffer();
        }
        return;
      }
      while (buffer.length >= 11) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < length) break;
        const cmd: CmdRecord = {
          id: buffer.readUInt32BE(4),
          commandSet: buffer[9]!,
          command: buffer[10]!,
          data: buffer.subarray(11, length),
        };
        buffer = buffer.subarray(length);
        receivedCommands.push(cmd);
        const reply = handleCommand(cmd);
        socket.write(makeReply(cmd.id, reply.errorCode ?? 0, reply.data ?? Buffer.alloc(0)));
      }
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

beforeEach(() => {
  receivedCommands = [];
  overrides = new Map();
  fakeSuspendStatus = 0;
});

function makeConfig(timeout = 3000) {
  return {
    protocol: "jdwp" as const,
    host: "127.0.0.1",
    port,
    timeout,
  };
}

/** Records the sequence of "commandSet:command" strings received so far */
function commandSequence(): string[] {
  return receivedCommands.map((c) => `${c.commandSet}:${c.command}`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("JDWPClient connection lifecycle", () => {
  it("performs handshake and ID sizes on connect()", async () => {
    const client = new JDWPClient(makeConfig());
    expect(client.isConnected()).toBe(false);
    await client.connect();
    expect(client.isConnected()).toBe(true);
    // connect() triggers exactly one VM/IDSizes round-trip
    expect(commandSequence()).toEqual(["1:7"]);
    await client.close();
    expect(client.isConnected()).toBe(false);
  });

  it("rejects when the handshake response is wrong", async () => {
    // Replace the server behavior for this test by using a raw net server
    const raw = net.createServer((socket) => {
      socket.once("data", () => {
        socket.write(Buffer.from("BAD-RESPONSE-OK!!", "utf8"));
      });
    });
    await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", resolve));
    const rawPort = (raw.address() as AddressInfo).port;
    const client = new JDWPClient({
      protocol: "jdwp",
      host: "127.0.0.1",
      port: rawPort,
      timeout: 2000,
    });
    await expect(client.connect()).rejects.toThrow(APIError);
    raw.close();
  });

  it("rejects commands with 'Not connected' before connect()", async () => {
    const client = new JDWPClient(makeConfig());
    await expect(client.version()).rejects.toThrow(/Not connected/);
    await expect(client.threads()).rejects.toThrow(/Not connected/);
  });

  it("connect() is idempotent when already connected", async () => {
    const client = new JDWPClient(makeConfig());
    await client.connect();
    await expect(client.connect()).resolves.toBeUndefined();
    expect(commandSequence()).toEqual(["1:7"]);
    await client.close();
  });
});

describe("JDWPClient metadata commands", () => {
  let client: JDWPClient;
  beforeEach(async () => {
    client = new JDWPClient(makeConfig());
    await client.connect();
  });
  afterEach(async () => {
    await client.close();
  });

  it("version() decodes description, protocol and runtime fields", async () => {
    const v = await client.version();
    expect(v.description).toBe("OpenJDK Debug Server");
    expect(v.protocolVersion).toBe("8.0");
    expect(v.runtimeVersion).toBe("25.0.1");
    expect(v.runtimeName).toBe("OpenJDK 64-Bit Server VM");
    expect(commandSequence()).toEqual(["1:7", "1:1"]);
  });

  it("surfaces non-zero error codes as ProtocolError", async () => {
    overrides.set("1:1", () => ({ errorCode: 20 }));
    await expect(client.version()).rejects.toThrow(/Get version failed/);
  });
});

describe("JDWPClient thread management", () => {
  let client: JDWPClient;
  beforeEach(async () => {
    client = new JDWPClient(makeConfig());
    await client.connect();
  });
  afterEach(async () => {
    await client.close();
  });

  it("threads() suspends VM, lists, then resumes (autoSuspend default)", async () => {
    const threads = await client.threads();
    expect(threads.map((t) => t.name)).toEqual(["main", "worker-1"]);
    expect(threads.every((t) => t.isSuspended === false)).toBe(true);
    expect(commandSequence()).toEqual([
      "1:7",
      "1:8", // suspend VM
      "1:4", // all threads
      "11:1", "11:4", // main: name + status
      "11:1", "11:4", // worker-1: name + status
      "1:9", // resume VM
    ]);
  });

  it("threads({keepSuspended:true}) skips the final VM resume", async () => {
    await client.threads({ keepSuspended: true });
    expect(commandSequence()).toEqual([
      "1:7",
      "1:8",
      "1:4",
      "11:1", "11:4",
      "11:1", "11:4",
    ]);
  });

  it("threads({autoSuspend:false}) never suspends the VM", async () => {
    await client.threads({ autoSuspend: false });
    expect(commandSequence()).toEqual([
      "1:7",
      "1:4",
      "11:1", "11:4",
      "11:1", "11:4",
    ]);
  });

  it("suspend()/resume() without target operate on the VM", async () => {
    await client.suspend();
    await client.resume();
    expect(commandSequence()).toEqual(["1:7", "1:8", "1:9"]);
  });

  it("suspend()/resume() with a thread id target that thread", async () => {
    await client.suspend("4096");
    await client.resume("4096");
    expect(commandSequence()).toEqual(["1:7", "11:2", "11:3"]);
  });

  it("stack() rejects with ThreadNotSuspended when thread is running", async () => {
    await expect(client.stack("4096")).rejects.toThrow(/not suspended/);
  });

  it("stack() suspends and resumes an autoSuspended running thread", async () => {
    // ThreadReference/FrameCount reply: int frame count
    overrides.set("11:7", () => ({ data: int32(0) }));
    // ThreadReference/Frames reply: frameCount + (frameID + location...)
    overrides.set("11:6", () => ({ data: int32(0) }));
    const frames = await client.stack("4096", { autoSuspend: true });
    expect(frames).toEqual([]);
    // Frame count is 0, so the client short-circuits without fetching frames
    expect(commandSequence()).toEqual([
      "1:7",
      "11:4", // status: not suspended
      "11:2", // suspend thread
      "11:7", // frame count
      "11:3", // resume thread
    ]);
  });
});

describe("JDWPClient event pipeline", () => {
  it("waitForEvent() rejects when not connected", async () => {
    const client = new JDWPClient(makeConfig());
    await expect(client.waitForEvent(100)).rejects.toThrow(/Not connected/);
  });

  it("receives pushed Composite events via waitForEvent()", async () => {
    const client = new JDWPClient(makeConfig(2000));
    await client.connect();
    const serverSocket = clientSockets[clientSockets.length - 1];

    // Push a ThreadStart composite event asynchronously
    const payload = compositeEventPayload(6 /* ThreadStart */, 42, THREAD_A);
    const packet = makeCommandPacket(7, 64, 100, payload);
    const pending = client.waitForEvent(1500);
    setTimeout(() => serverSocket!.write(packet), 50);
    const evt = await pending;
    expect(evt).not.toBeNull();
    expect(evt?.type).toBe("thread_start");
    expect(evt?.threadId).toBe("4096");
    await client.close();
  });

  it("drainEvents() returns queued events without waiting", async () => {
    const client = new JDWPClient(makeConfig());
    await client.connect();
    const serverSocket = clientSockets[clientSockets.length - 1];
    serverSocket!.write(makeCommandPacket(8, 64, 100, compositeEventPayload(7 /* ThreadDeath */, 43, THREAD_B)));
    await new Promise((r) => setTimeout(r, 100));
    const events = client.drainEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("thread_death");
    // Queue is emptied after draining
    expect(client.drainEvents()).toHaveLength(0);
    await client.close();
  });

  it("waitForEvent() returns null on timeout", async () => {
    const client = new JDWPClient(makeConfig());
    await client.connect();
    const evt = await client.waitForEvent(120);
    expect(evt).toBeNull();
    await client.close();
  });

  it("routes events to a push consumer registered via setEventHandler()", async () => {
    const client = new JDWPClient(makeConfig());
    await client.connect();
    const serverSocket = clientSockets[clientSockets.length - 1];
    const received: string[] = [];
    client.setEventHandler((evt) => received.push(evt.type));
    serverSocket!.write(
      makeCommandPacket(9, 64, 100, compositeEventPayload(7 /* ThreadDeath */, 44, THREAD_B)),
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(received).toEqual(["thread_death"]);
    // Consumer mode: events never enter the queue drained by drainEvents()
    expect(client.drainEvents()).toHaveLength(0);
    client.setEventHandler(null);
    await client.close();
  });
});

describe("JDWPClient error handling", () => {
  it("rejects config with invalid timeout", () => {
    expect(
      () =>
        new JDWPClient({
          protocol: "jdwp",
          host: "127.0.0.1",
          port: 1,
          timeout: 0,
        }),
    ).toThrow();
  });

  it("connection to a dead port fails with ConnectionFailed", async () => {
    const client = new JDWPClient({
      protocol: "jdwp",
      host: "127.0.0.1",
      port: 1,
      timeout: 1000,
    });
    await expect(client.connect()).rejects.toThrow(APIError);
    expect(client.isConnected()).toBe(false);
  });

  it("unknown commands surface the server error code", async () => {
    const client = new JDWPClient(makeConfig());
    await client.connect();
    overrides.set("1:12", () => ({ errorCode: 1 }));
    await expect(client.capabilities()).rejects.toThrow(/Get capabilities failed/);
    await client.close();
  });
});
