import { describe, it, expect, vi } from 'vitest';
import {
  setBreakpointRequest,
  clearBreakpointRequest,
  clearAllBreakpoints,
  setStepRequest,
  setClassPrepareRequest,
  setThreadStartRequest,
  setThreadDeathRequest,
  setThreadRequest,
  setExceptionRequest,
  setFieldRequest,
  parseEvent,
} from '../event.js';
import { EventType, SuspendPolicy, StepKind, StepSize } from '../protocol/index.js';

describe('event', () => {
  const mockExecutor = {
    sendPacket: vi.fn().mockResolvedValue(undefined),
    readReply: vi.fn().mockResolvedValue({
      errorCode: 0,
      message: '',
      data: Buffer.alloc(0),
    }),
    idSizes: {
      fieldIDSize: 8,
      methodIDSize: 8,
      objectIDSize: 8,
      referenceTypeIDSize: 8,
      frameIDSize: 8,
    },
  };

  describe('setBreakpointRequest', () => {
    it('should encode a count filter for hit-count breakpoints', async () => {
      const executor = {
        sendPacket: vi.fn().mockResolvedValue(undefined),
        readReply: vi.fn().mockResolvedValue({
          errorCode: 0,
          message: '',
          data: Buffer.from([0, 0, 0, 1]),
        }),
        idSizes: {
          fieldIDSize: 8,
          methodIDSize: 8,
          objectIDSize: 8,
          referenceTypeIDSize: 8,
          frameIDSize: 8,
        },
      };
      await setBreakpointRequest(executor, '1', '1', 0n, 1, 3);
      const packet = executor.sendPacket.mock.calls[0]?.[0] as Buffer;
      // Modifier count: LocationOnly + Count
      expect(packet.readUInt32BE(13)).toBe(2);
      // Count modifier kind is 1 per the JDWP specification
      expect(packet.subarray(packet.length - 5)).toEqual(Buffer.from([1, 0, 0, 0, 3]));
    });

    it('should encode a conditional modifier for conditional breakpoints', async () => {
      const executor = {
        sendPacket: vi.fn().mockResolvedValue(undefined),
        readReply: vi.fn().mockResolvedValue({
          errorCode: 0,
          message: '',
          data: Buffer.from([0, 0, 0, 1]),
        }),
        idSizes: {
          fieldIDSize: 8,
          methodIDSize: 8,
          objectIDSize: 8,
          referenceTypeIDSize: 8,
          frameIDSize: 8,
        },
      };
      await setBreakpointRequest(executor, '1', '1', 0n, 1, undefined, 'i > 10');
      const packet = executor.sendPacket.mock.calls[0]?.[0] as Buffer;
      // Modifier count: LocationOnly + Conditional
      expect(packet.readUInt32BE(13)).toBe(2);
      // Conditional modifier kind (2) followed by the 4-byte length prefixed expression
      // Tail layout: kind(1) + length(4) + expression(6) = 11 bytes
      const modifier = packet.subarray(packet.length - 11);
      expect(modifier[0]).toBe(2);
      expect(modifier.readUInt32BE(1)).toBe(6);
      expect(modifier.subarray(5).toString('utf8')).toBe('i > 10');
    });

    it('should encode both conditional and count modifiers in order', async () => {
      const executor = {
        sendPacket: vi.fn().mockResolvedValue(undefined),
        readReply: vi.fn().mockResolvedValue({
          errorCode: 0,
          message: '',
          data: Buffer.from([0, 0, 0, 1]),
        }),
        idSizes: {
          fieldIDSize: 8,
          methodIDSize: 8,
          objectIDSize: 8,
          referenceTypeIDSize: 8,
          frameIDSize: 8,
        },
      };
      await setBreakpointRequest(executor, '1', '1', 0n, 1, 5, 'ready');
      const packet = executor.sendPacket.mock.calls[0]?.[0] as Buffer;
      // Modifier count: LocationOnly + Conditional + Count
      expect(packet.readUInt32BE(13)).toBe(3);
      // Tail layout: kind(1) + length(4) + expr(5) + kind(1) + count(4) = 15 bytes
      const tail = packet.subarray(packet.length - 15);
      // Conditional modifier (kind 2) then Count modifier (kind 1, must be last)
      expect(tail[0]).toBe(2);
      expect(tail.readUInt32BE(1)).toBe(5);
      expect(tail.subarray(5, 10).toString('utf8')).toBe('ready');
      expect(tail.subarray(10)).toEqual(Buffer.from([1, 0, 0, 0, 5]));
    });

    it('should set breakpoint request success', async () => {
      mockExecutor.readReply.mockResolvedValueOnce({
        errorCode: 0,
        message: '',
        data: Buffer.from([0, 0, 0, 1]),
      });
      const requestID = await setBreakpointRequest(mockExecutor, '1', '1', 0n);
      expect(requestID).toBe(1);
    });
  });

  describe('clearBreakpointRequest', () => {
    it('should clear breakpoint request success', async () => {
      await clearBreakpointRequest(mockExecutor, 1);
      expect(mockExecutor.sendPacket).toHaveBeenCalled();
    });
  });

  describe('clearAllBreakpoints', () => {
    it('should clear all breakpoints success', async () => {
      await clearAllBreakpoints(mockExecutor);
      expect(mockExecutor.sendPacket).toHaveBeenCalled();
    });
  });

  describe('setStepRequest', () => {
    it('should set step request success', async () => {
      mockExecutor.readReply.mockResolvedValueOnce({
        errorCode: 0,
        message: '',
        data: Buffer.from([0, 0, 0, 1]),
      });
      const requestID = await setStepRequest(mockExecutor, '1', StepSize.Line, StepKind.Over);
      expect(requestID).toBe(1);
    });

    it('should encode a Step modifier with size and depth', async () => {
      const executor = {
        sendPacket: vi.fn().mockResolvedValue(undefined),
        readReply: vi.fn().mockResolvedValue({
          errorCode: 0,
          message: '',
          data: Buffer.from([0, 0, 0, 1]),
        }),
        idSizes: {
          fieldIDSize: 8,
          methodIDSize: 8,
          objectIDSize: 8,
          referenceTypeIDSize: 8,
          frameIDSize: 8,
        },
      };
      await setStepRequest(executor, '1', StepSize.Line, StepKind.Out, SuspendPolicy.All);
      const packet = executor.sendPacket.mock.calls[0]?.[0] as Buffer;
      // Modifier count: 1 (Step)
      expect(packet.readUInt32BE(13)).toBe(1);
      // Tail layout: kind(1) + threadID(8) + size(4) + depth(4) = 17 bytes
      const tail = packet.subarray(packet.length - 17);
      // Step modifier kind is 10 per the JDWP specification
      expect(tail[0]).toBe(10);
      expect(tail.subarray(1, 9)).toEqual(Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]));
      expect(tail.readUInt32BE(9)).toBe(StepSize.Line);
      expect(tail.readUInt32BE(13)).toBe(StepKind.Out);
    });
  });

  describe('setClassPrepareRequest', () => {
    it('should set class prepare request success', async () => {
      mockExecutor.readReply.mockResolvedValueOnce({
        errorCode: 0,
        message: '',
        data: Buffer.from([0, 0, 0, 1]),
      });
      const requestID = await setClassPrepareRequest(mockExecutor);
      expect(requestID).toBe(1);
    });
  });

  describe('setThreadStartRequest', () => {
    it('should set thread start request success', async () => {
      mockExecutor.readReply.mockResolvedValueOnce({
        errorCode: 0,
        message: '',
        data: Buffer.from([0, 0, 0, 1]),
      });
      const requestID = await setThreadStartRequest(mockExecutor);
      expect(requestID).toBe(1);
    });
  });

  describe('setThreadDeathRequest', () => {
    it('should set thread death request success', async () => {
      mockExecutor.readReply.mockResolvedValueOnce({
        errorCode: 0,
        message: '',
        data: Buffer.from([0, 0, 0, 1]),
      });
      const requestID = await setThreadDeathRequest(mockExecutor);
      expect(requestID).toBe(1);
    });
  });

  describe('setThreadRequest', () => {
    it('should encode a ThreadOnly modifier (kind 3)', async () => {
      const executor = {
        sendPacket: vi.fn().mockResolvedValue(undefined),
        readReply: vi.fn().mockResolvedValue({
          errorCode: 0,
          message: '',
          data: Buffer.from([0, 0, 0, 1]),
        }),
        idSizes: {
          fieldIDSize: 8,
          methodIDSize: 8,
          objectIDSize: 8,
          referenceTypeIDSize: 8,
          frameIDSize: 8,
        },
      };
      await setThreadRequest(executor, EventType.ThreadStart, '5', SuspendPolicy.EventThread);
      const packet = executor.sendPacket.mock.calls[0]?.[0] as Buffer;
      // Modifier count: 1 (ThreadOnly)
      expect(packet.readUInt32BE(13)).toBe(1);
      // Tail layout: kind(1) + threadID(8) = 9 bytes
      const tail = packet.subarray(packet.length - 9);
      // ThreadOnly modifier kind is 3 per the JDWP specification
      expect(tail[0]).toBe(3);
      expect(tail.subarray(1)).toEqual(Buffer.from([0, 0, 0, 0, 0, 0, 0, 5]));
    });
  });

  describe('setExceptionRequest', () => {
    it('should encode an ExceptionOnly modifier (kind 8)', async () => {
      const executor = {
        sendPacket: vi.fn().mockResolvedValue(undefined),
        readReply: vi.fn().mockResolvedValue({
          errorCode: 0,
          message: '',
          data: Buffer.from([0, 0, 0, 1]),
        }),
        idSizes: {
          fieldIDSize: 8,
          methodIDSize: 8,
          objectIDSize: 8,
          referenceTypeIDSize: 8,
          frameIDSize: 8,
        },
      };
      await setExceptionRequest(executor, null, true, false);
      const packet = executor.sendPacket.mock.calls[0]?.[0] as Buffer;
      // Modifier count: 1 (ExceptionOnly)
      expect(packet.readUInt32BE(13)).toBe(1);
      // Tail layout: kind(1) + refTypeID(8) + caught(1) + uncaught(1) = 11 bytes
      const tail = packet.subarray(packet.length - 11);
      // ExceptionOnly modifier kind is 8 per the JDWP specification
      expect(tail[0]).toBe(8);
      expect(tail.subarray(1, 9)).toEqual(Buffer.alloc(8));
      expect(tail[9]).toBe(1);
      expect(tail[10]).toBe(0);
    });
  });

  describe('setFieldRequest', () => {
    it('should encode a FieldOnly modifier (kind 9)', async () => {
      const executor = {
        sendPacket: vi.fn().mockResolvedValue(undefined),
        readReply: vi.fn().mockResolvedValue({
          errorCode: 0,
          message: '',
          data: Buffer.from([0, 0, 0, 1]),
        }),
        idSizes: {
          fieldIDSize: 8,
          methodIDSize: 8,
          objectIDSize: 8,
          referenceTypeIDSize: 8,
          frameIDSize: 8,
        },
      };
      await setFieldRequest(executor, EventType.FieldAccess, '1', '2');
      const packet = executor.sendPacket.mock.calls[0]?.[0] as Buffer;
      // Modifier count: 1 (FieldOnly)
      expect(packet.readUInt32BE(13)).toBe(1);
      // Tail layout: kind(1) + declaring(8) + fieldID(8) = 17 bytes
      const tail = packet.subarray(packet.length - 17);
      // FieldOnly modifier kind is 9 per the JDWP specification
      expect(tail[0]).toBe(9);
      expect(tail.subarray(1, 9)).toEqual(Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]));
      expect(tail.subarray(9)).toEqual(Buffer.from([0, 0, 0, 0, 0, 0, 0, 2]));
    });
  });

  describe('parseEvent', () => {
    it('should parse event no events', () => {
      const data = Buffer.concat([
        Buffer.from([0]),
        Buffer.from([0, 0, 0, 0]),
      ]);
      const event = parseEvent(data, mockExecutor.idSizes);
      expect(event).toBeNull();
    });

    it('should parse event breakpoint', () => {
      const data = Buffer.concat([
        Buffer.from([0]),
        Buffer.from([0, 0, 0, 1]),
        Buffer.from([EventType.Breakpoint]),
        Buffer.from([0, 0, 0, 1]),
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
        Buffer.from([0]), // type tag
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), // classID
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), // methodID
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]), // codeIndex
      ]);
      const event = parseEvent(data, mockExecutor.idSizes);
      expect(event).not.toBeNull();
      expect(event?.type).toBe('breakpoint');
      expect(event?.threadId).toBe('1');
    });

    it('should parse event step', () => {
      const data = Buffer.concat([
        Buffer.from([0]),
        Buffer.from([0, 0, 0, 1]),
        Buffer.from([EventType.SingleStep]),
        Buffer.from([0, 0, 0, 1]),
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
        Buffer.from([0]), // type tag
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), // classID
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), // methodID
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]), // codeIndex
      ]);
      const event = parseEvent(data, mockExecutor.idSizes);
      expect(event).not.toBeNull();
      expect(event?.type).toBe('step');
      expect(event?.threadId).toBe('1');
    });

    it('should parse event thread start', () => {
      const data = Buffer.concat([
        Buffer.from([0]),
        Buffer.from([0, 0, 0, 1]),
        Buffer.from([EventType.ThreadStart]),
        Buffer.from([0, 0, 0, 1]),
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
      ]);
      const event = parseEvent(data, mockExecutor.idSizes);
      expect(event).not.toBeNull();
      expect(event?.type).toBe('thread_start');
      expect(event?.threadId).toBe('1');
    });

    it('should parse event thread death', () => {
      const data = Buffer.concat([
        Buffer.from([0]),
        Buffer.from([0, 0, 0, 1]),
        Buffer.from([EventType.ThreadDeath]),
        Buffer.from([0, 0, 0, 1]),
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]),
      ]);
      const event = parseEvent(data, mockExecutor.idSizes);
      expect(event).not.toBeNull();
      expect(event?.type).toBe('thread_death');
      expect(event?.threadId).toBe('1');
    });
  });
});
