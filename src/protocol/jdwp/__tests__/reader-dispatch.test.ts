import { describe, it, expect } from "vitest";
import * as net from "node:net";
import { JDWPClient } from "../client.js";

interface ClientInternals {
  socket: net.Socket;
  idSizes: unknown;
  connected: boolean;
  startReader(): void;
  stopReader(): void;
  consumeReaderChunk(chunk: Buffer): void;
  waitForEvent(timeout: number): Promise<{ type: string; threadId?: string } | null>;
  readReply(): Promise<{ errorCode: number; message: string; data: Buffer }>;
}

function packet(flags: number, commandSet: number, command: number, data: Buffer): Buffer {
  const length = 11 + data.length;
  const buffer = Buffer.alloc(length);
  buffer.writeUInt32BE(length, 0);
  buffer.writeUInt32BE(1, 4);
  buffer[8] = flags;
  buffer[9] = commandSet;
  buffer[10] = command;
  data.copy(buffer, 11);
  return buffer;
}

function replyPacket(data: Buffer): Buffer {
  const length = 11 + data.length;
  const buffer = Buffer.alloc(length);
  buffer.writeUInt32BE(length, 0);
  buffer.writeUInt32BE(1, 4);
  buffer[8] = 0x80;
  buffer.writeUInt16BE(0, 9);
  data.copy(buffer, 11);
  return buffer;
}

function breakpointEvent(): Buffer {
  return Buffer.concat([
    Buffer.from([1]), // suspend policy
    Buffer.from([0, 0, 0, 1]), // event count
    Buffer.from([2]), // event kind: breakpoint
    Buffer.alloc(4), // request id
    Buffer.alloc(8, 1), // thread id
    Buffer.from([1]), // location type tag
    Buffer.alloc(8), // class id
    Buffer.alloc(8), // method id
    Buffer.alloc(8), // code index
  ]);
}

function createInternals(): ClientInternals {
  const client = new JDWPClient({
    protocol: "jdwp",
    host: "127.0.0.1",
    port: 1,
    timeout: 1000,
  });
  const internals = client as unknown as ClientInternals;
  internals.socket = new net.Socket();
  internals.idSizes = {
    fieldIDSize: 8,
    methodIDSize: 8,
    objectIDSize: 8,
    referenceTypeIDSize: 8,
    frameIDSize: 8,
  };
  internals.connected = true;
  internals.startReader();
  return internals;
}

describe("JDWP reader dispatch", () => {
  it("delivers event packets instead of dropping them", async () => {
    const internals = createInternals();
    internals.consumeReaderChunk(packet(0x00, 64, 100, breakpointEvent()));
    const event = await internals.waitForEvent(50);
    expect(event?.type).toBe("breakpoint");
    internals.stopReader();
  });

  it("dispatches reply packets while the reader is active", async () => {
    const internals = createInternals();
    const payload = Buffer.from([0x2a, 0x2b]);
    internals.consumeReaderChunk(replyPacket(payload));
    const reply = await internals.readReply();
    expect(reply.errorCode).toBe(0);
    expect(reply.data).toEqual(payload);
    internals.stopReader();
  });
});