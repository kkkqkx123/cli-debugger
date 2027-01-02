/**
 * JDWP Client Implementation
 * Implements DebugProtocol interface for Java Debug Wire Protocol
 */

import * as net from "node:net";
import type { DebugProtocol } from "../base.js";
import type { DebugConfig } from "../../types/config.js";
import type { PerfTargetHint } from "../../types/perf.js";
import type { EvalOptions, EvalResult, ExtendedBreakpointInfo, TypeInfo, SymbolInfo, TargetMetadata, ThreadBatchInfo, ExpandedVariable, FieldInfo, FeatureName, ExtendedDebugProtocol } from "../extended.js";
import { DebugConfigSchema } from "../../types/config.js";
import type { VersionInfo, Capabilities } from "../../types/metadata.js";
import type {
  ThreadInfo,
  StackFrame,
  BreakpointInfo,
  Variable,
  DebugEvent,
} from "../../types/debug.js";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import { EventChannel } from "../events.js";
import { performHandshake } from "./handshake.js";
import { decodeReplyPacket } from "./codec.js";
import { type IDSizes, StepKind } from "./protocol/index.js";
import * as vm from "./vm.js";
import * as event from "./event.js";
import { JDWPBreakpoints } from "./breakpoints.js";
import {
  evalExpression,
  getTypeInfo as getTypeInfoImpl,
  getSymbol as getSymbolImpl,
  getTargetMetadata as getTargetMetadataImpl,
  getThreadBatchInfo as getThreadBatchInfoImpl,
} from "./extended.js";
import {
  locals as localsImpl,
  fields as fieldsImpl,
  expandVariable as expandVariableImpl,
  setField as setFieldImpl,
} from "./inspection.js";
import {
  threads as threadsImpl,
  stack as stackImpl,
  threadState as threadStateImpl,
  suspend as suspendImpl,
  resume as resumeImpl,
  step as stepImpl,
} from "./thread-commands.js";

interface BufferedReply {
  errorCode: number;
  message: string;
  data: Buffer;
}

interface ReplyWaiter {
  resolve: (reply: BufferedReply) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * JDWP Client
 */
export class JDWPClient implements DebugProtocol, ExtendedDebugProtocol {
  private config: DebugConfig;
  private socket: net.Socket | null = null;
  private connected = false;
  private idSizes: IDSizes | null = null;
  private readonly breakpointManager: JDWPBreakpoints;
  private packetBuffer: Buffer = Buffer.alloc(0);
  private readerStarted = false;
  private readerBuffer: Buffer = Buffer.alloc(0);
  private readerCleanup: (() => void) | null = null;
  private replyQueue: BufferedReply[] = [];
  private replyWaiters: ReplyWaiter[] = [];
  /** Shared event pump: bounded queue (cap 2000), waiter wakeup, push consumer */
  private events = new EventChannel(2000);
  private commandChain: Promise<unknown> = Promise.resolve();

  constructor(config: DebugConfig) {
    // Validate configuration
    this.config = DebugConfigSchema.parse(config);
    this.breakpointManager = new JDWPBreakpoints({
      executeCommand: <T>(fn: (executor: vm.JDWPCommandExecutor) => Promise<T>) =>
        this.executeCommand(fn),
      isConnected: () => this.isConnected(),
    });
  }

  // ==================== Lifecycle ====================

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    return new Promise((resolve, reject) => {
      const address = `${this.config.host}:${this.config.port}`;

      this.socket = new net.Socket();
      this.socket.setTimeout(this.config.timeout);

      this.socket.on("error", (err) => {
        reject(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.ConnectionFailed,
            `Failed to connect to ${address}`,
            { host: this.config.host, port: this.config.port, phase: "connection" },
            err,
          ),
        );
      });

      this.socket.on("timeout", () => {
        this.socket?.destroy();
        reject(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.ConnectionTimeout,
            `Connection to ${address} timed out`,
            { host: this.config.host, port: this.config.port, timeout: this.config.timeout, phase: "connection" },
          ),
        );
      });

      this.socket.connect(this.config.port, this.config.host, async () => {
        if (!this.socket) {
          reject(
            new APIError(
              ErrorType.ConnectionError,
              ErrorCodes.ConnectionClosed,
              "Socket not available",
              { host: this.config.host, port: this.config.port, phase: "connection" },
            ),
          );
          return;
        }
        try {
          // Perform handshake
          await performHandshake(this.socket, this.config.timeout);

          // Get ID sizes - use a temporary executor since we don't have idSizes yet
          const executor: vm.JDWPCommandExecutor = {
            sendPacket: (packet) => this.sendPacket(packet),
            readReply: () => this.readReply(),
            idSizes: {
              fieldIDSize: 8,
              methodIDSize: 8,
              objectIDSize: 8,
              referenceTypeIDSize: 8,
              frameIDSize: 8,
            },
          };
          this.idSizes = await vm.getIDSizes(executor);

          this.connected = true;
          // Disable the idle socket timeout; command timeouts are enforced
          // by readReply/awaitReply and events may legitimately be idle.
          this.socket.setTimeout(0);
          this.startReader();
          resolve();
        } catch (err) {
          this.socket?.destroy();
          this.connected = false;
          this.socket = null;
          reject(err);
        }
      });
    });
  }

  async close(): Promise<void> {
    if (!this.connected || !this.socket) {
      return;
    }

    const socket = this.socket;
    this.stopReader();
    this.connected = false;
    this.socket = null;

    return new Promise((resolve) => {
      const timeoutId = setTimeout(() => {
        // Force destroy if timeout
        socket.destroy();
        resolve();
      }, 3000);

      socket.end(() => {
        clearTimeout(timeoutId);
        resolve();
      });

      socket.on("error", () => {
        clearTimeout(timeoutId);
        resolve();
      });
    });
  }

  isConnected(): boolean {
    return this.connected;
  }

  // ==================== Metadata ====================

  protocolName(): string {
    return "jdwp";
  }

  supportedLanguages(): string[] {
    return ["java", "kotlin", "scala"];
  }

  async version(): Promise<VersionInfo> {
    return this.executeCommand((executor) => vm.getVersion(executor));
  }

  async capabilities(): Promise<Capabilities> {
    return this.executeCommand((executor) => vm.getCapabilities(executor));
  }

  // ==================== Thread Management ====================

  /** Get all threads. */
  async threads(options?: { keepSuspended?: boolean; autoSuspend?: boolean }): Promise<ThreadInfo[]> {
    return threadsImpl((fn) => this.executeCommand(fn), options);
  }

  /** Get stack frames for a thread. */
  async stack(threadId: string, options?: { autoSuspend?: boolean }): Promise<StackFrame[]> {
    return stackImpl((fn) => this.executeCommand(fn), threadId, options);
  }

  async threadState(threadId: string): Promise<string> {
    return threadStateImpl((fn) => this.executeCommand(fn), threadId);
  }

  // ==================== Execution Control ====================

  async suspend(threadId?: string): Promise<void> {
    return suspendImpl((fn) => this.executeCommand(fn), threadId);
  }

  async resume(threadId?: string): Promise<void> {
    return resumeImpl((fn) => this.executeCommand(fn), threadId);
  }

  async stepInto(threadId: string): Promise<void> {
    return stepImpl(
      (fn) => this.executeCommand(fn),
      threadId,
      StepKind.Into,
      (executor) => this.waitForEventInternal(executor, this.config.timeout),
    );
  }

  async stepOver(threadId: string): Promise<void> {
    return stepImpl(
      (fn) => this.executeCommand(fn),
      threadId,
      StepKind.Over,
      (executor) => this.waitForEventInternal(executor, this.config.timeout),
    );
  }

  async stepOut(threadId: string): Promise<void> {
    return stepImpl(
      (fn) => this.executeCommand(fn),
      threadId,
      StepKind.Out,
      (executor) => this.waitForEventInternal(executor, this.config.timeout),
    );
  }

  // ==================== Breakpoint Management ====================

  async setBreakpoint(
    location: string,
    condition?: string,
    type?: 'line' | 'method-entry' | 'method-exit' | 'exception' | 'field-access' | 'field-modify' | 'class-load' | 'class-unload' | 'thread-start' | 'thread-death',
    hitCount?: number,
  ): Promise<string> {
    return this.breakpointManager.setBreakpoint(location, condition, type, hitCount);
  }

  async removeBreakpoint(id: string): Promise<void> {
    return this.breakpointManager.removeBreakpoint(id);
  }

  async clearBreakpoints(): Promise<void> {
    return this.breakpointManager.clearBreakpoints();
  }

  async breakpoints(): Promise<BreakpointInfo[]> {
    return this.breakpointManager.breakpoints();
  }

  async enableBreakpoint(id: string): Promise<void> {
    return this.breakpointManager.enableBreakpoint(id);
  }

  async disableBreakpoint(id: string): Promise<void> {
    return this.breakpointManager.disableBreakpoint(id);
  }

  async getBreakpointInfo(id: string): Promise<ExtendedBreakpointInfo> {
    return this.breakpointManager.getBreakpointInfo(id);
  }

  // ==================== Variable Inspection ====================

  async locals(threadId: string, frameIndex: number): Promise<Variable[]> {
    return localsImpl((fn) => this.executeCommand(fn), threadId, frameIndex);
  }

  async fields(objectId: string): Promise<Variable[]> {
    return fieldsImpl((fn) => this.executeCommand(fn), objectId);
  }

  // ==================== Variable Expansion ====================

  async expandVariable(objectId: string, depth: number = 1): Promise<ExpandedVariable[]> {
    return expandVariableImpl((fn) => this.executeCommand(fn), objectId, depth);
  }

  async setField(objectId: string, fieldId: string, value: unknown): Promise<void> {
    return setFieldImpl((fn) => this.executeCommand(fn), objectId, fieldId, value);
  }

  // ==================== Event Handling ====================

  async waitForEvent(timeout?: number): Promise<DebugEvent | null> {
    if (!this.connected || !this.readerStarted) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
        { host: this.config.host, port: this.config.port },
      );
    }
    return this.events.waitForEvent(
      timeout ?? this.config.timeout,
      () => this.connected && this.readerStarted,
    );
  }

  /** Drain events already decoded by the reader without waiting. */
  drainEvents(): DebugEvent[] {
    return this.events.drain();
  }

  /**
   * Register an event-push consumer (EventPushCapable). While a handler is
   * set, decoded events are delivered straight to it and never enter the
   * queue; passing null restores waitForEvent/drainEvents semantics.
   */
  setEventHandler(handler: ((event: DebugEvent) => void) | null): void {
    this.events.setEventHandler(handler);
  }

  // ==================== Private Methods ====================

  private async executeCommand<T>(
    fn: (executor: vm.JDWPCommandExecutor) => Promise<T>,
  ): Promise<T> {
    if (!this.socket || !this.idSizes) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
        { host: this.config.host, port: this.config.port, connected: this.connected, hasSocket: !!this.socket, hasIDSizes: !!this.idSizes },
      );
    }

    const executor: vm.JDWPCommandExecutor = {
      sendPacket: (packet) => this.sendPacket(packet),
      readReply: () => this.readReply(),
      idSizes: this.idSizes,
    };

    // Only one command may be outstanding at a time. The reader loop is the
    // sole socket consumer, so command replies and events cannot be stolen by
    // a concurrent waitForEvent call.
    const run = (): Promise<T> => {
      this.replyQueue = [];
      return fn(executor);
    };
    const result = this.commandChain.then(run, run);
    this.commandChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private startReader(): void {
    if (!this.socket || this.readerStarted) return;
    this.readerStarted = true;
    const socket = this.socket;
    const onData = (chunk: Buffer) => this.consumeReaderChunk(chunk);
    const onError = (err: Error) => this.failReader(err);
    const onClose = () => this.failReader(new Error("Connection closed"));
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    this.readerCleanup = () => {
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };
    if (this.packetBuffer.length > 0) {
      const buffered = this.packetBuffer;
      this.packetBuffer = Buffer.alloc(0);
      this.consumeReaderChunk(buffered);
    }
  }

  private consumeReaderChunk(chunk: Buffer): void {
    this.readerBuffer = Buffer.concat([this.readerBuffer, chunk]);
    while (this.readerBuffer.length >= 4) {
      const length = this.readerBuffer.readUInt32BE(0);
      if (length < 11 || length > 64 * 1024 * 1024) {
        this.failReader(new Error(`Invalid JDWP packet length: ${length}`));
        return;
      }
      if (this.readerBuffer.length < length) break;
      const packet = this.readerBuffer.subarray(0, length);
      this.readerBuffer = this.readerBuffer.subarray(length);

      const flags = packet[8];
      if (flags === 0x80) {
        try {
          this.deliverReply(decodeReplyPacket(packet.subarray(4)));
        } catch (err) {
          this.failReader(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        continue;
      }

      // Event packet: command set 64 (EventRequest), command 100 (Composite).
      // Never drop it while a command is waiting for its reply.
      if (flags === 0x00 && packet[9] === 64 && this.idSizes) {
        try {
          const decoded = event.parseEvent(packet.subarray(11), this.idSizes);
          if (decoded) this.enqueueEvent(decoded);
        } catch {
          // Malformed event payload; ignore rather than killing the session
        }
      }
    }
  }

  private deliverReply(reply: BufferedReply): void {
    const waiter = this.replyWaiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(reply);
      return;
    }
    this.replyQueue.push(reply);
  }

  private enqueueEvent(decoded: DebugEvent): void {
    this.events.enqueue(decoded);
  }

  private failReader(err: Error): void {
    const apiError =
      err instanceof APIError
        ? err
        : new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.ConnectionClosed,
            "Connection error",
            { host: this.config.host, port: this.config.port, phase: "read" },
            err,
          );
    this.stopReader(apiError);
  }

  private stopReader(err?: Error): void {
    this.readerStarted = false;
    if (this.readerCleanup) {
      this.readerCleanup();
      this.readerCleanup = null;
    }
    const failure =
      err ??
      new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Connection closed",
        { host: this.config.host, port: this.config.port, phase: "read" },
      );
    const waiters = this.replyWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(failure);
    }
    this.events.reset();
    this.replyQueue = [];
    this.readerBuffer = Buffer.alloc(0);
  }

  private awaitReply(): Promise<BufferedReply> {
    const queued = this.replyQueue.shift();
    if (queued) return Promise.resolve(queued);
    if (!this.readerStarted) {
      return Promise.reject(
        new APIError(
          ErrorType.ConnectionError,
          ErrorCodes.ConnectionClosed,
          "Not connected",
          { host: this.config.host, port: this.config.port, phase: "read" },
        ),
      );
    }
    return new Promise<BufferedReply>((resolve, reject) => {
      const waiter: ReplyWaiter = { resolve, reject, timer: setTimeout(() => {}, 0) };
      waiter.timer = setTimeout(() => {
        const index = this.replyWaiters.indexOf(waiter);
        if (index >= 0) this.replyWaiters.splice(index, 1);
        reject(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.Timeout,
            "Read timeout",
            { host: this.config.host, port: this.config.port, timeout: this.config.timeout, phase: "read" },
          ),
        );
      }, this.config.timeout);
      this.replyWaiters.push(waiter);
    });
  }

  private async sendPacket(packet: Buffer): Promise<void> {
    if (!this.socket) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Socket not available",
        { host: this.config.host, port: this.config.port, phase: "send" },
      );
    }
    const socket = this.socket;
    return new Promise((resolve, reject) => {
      socket.write(packet, (err) => {
        if (err) {
          reject(
            new APIError(
              ErrorType.ConnectionError,
              ErrorCodes.ConnectionClosed,
              "Failed to send packet",
              { host: this.config.host, port: this.config.port, packetLength: packet.length, phase: "send" },
              err,
            ),
          );
        } else {
          resolve();
        }
      });
    });
  }

  private async readReply(): Promise<{
    errorCode: number;
    message: string;
    data: Buffer;
  }> {
    if (this.readerStarted) {
      return this.awaitReply();
    }
    if (!this.socket) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Socket not available",
        { host: this.config.host, port: this.config.port, phase: "read" },
      );
    }
    const socket = this.socket;
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.Timeout,
            "Read timeout",
            { host: this.config.host, port: this.config.port, timeout: this.config.timeout, phase: "read" },
          ),
        );
      }, this.config.timeout);

      const onData = (chunk: Buffer) => {
        this.packetBuffer = Buffer.concat([this.packetBuffer, chunk]);

        // Process all complete packets in buffer
        while (this.packetBuffer.length >= 4) {
          const length = this.packetBuffer.readUInt32BE(0);

          // Check if we have complete packet
          if (this.packetBuffer.length < length) {
            break;
          }

          const packetData = this.packetBuffer.subarray(4, length);
          this.packetBuffer = this.packetBuffer.subarray(length);

          // Check if this is a reply packet (flag = 0x80) or command packet (flag = 0)
          const flags = packetData[4];

          if (flags === 0x80) {
            // This is a reply packet
            clearTimeout(timeoutId);
            socket.removeListener("data", onData);
            socket.removeListener("error", onError);
            socket.removeListener("close", onClose);

            try {
              const reply = decodeReplyPacket(packetData);
              resolve({
                errorCode: reply.errorCode,
                message: reply.message,
                data: reply.data,
              });
              return;
            } catch (err) {
              reject(err);
              return;
            }
          } else {
            // This is a command packet (event from JVM) - skip it
            // Events are handled separately via waitForEvent
            continue;
          }
        }
      };

      const onError = (err: Error) => {
        clearTimeout(timeoutId);
        reject(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.ConnectionClosed,
            "Connection error",
            { host: this.config.host, port: this.config.port, phase: "read" },
            err,
          ),
        );
      };

      const onClose = () => {
        clearTimeout(timeoutId);
        reject(
          new APIError(
            ErrorType.ConnectionError,
            ErrorCodes.ConnectionClosed,
            "Connection closed",
            { host: this.config.host, port: this.config.port, phase: "read" },
          ),
        );
      };

      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);

      // Process existing buffer
      if (this.packetBuffer.length > 0) {
        onData(Buffer.alloc(0));
      }
    });
  }

  private async waitForEventInternal(
    _executor: vm.JDWPCommandExecutor,
    timeout: number,
  ): Promise<DebugEvent | null> {
    if (!this.idSizes) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "ID sizes not available",
        { host: this.config.host, port: this.config.port },
      );
    }
    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      // Calculate remaining time for this iteration
      const remainingTime = timeout - (Date.now() - startTime);
      if (remainingTime <= 0) {
        break;
      }

      // Read packet with remaining time as timeout
      try {
        // Temporarily override timeout for readReply
        const originalTimeout = this.config.timeout;
        this.config.timeout = Math.min(remainingTime, originalTimeout);

        const reply = await this.readReply();

        // Restore original timeout
        this.config.timeout = originalTimeout;

        // Check if this is an event packet (command set 64)
        if (reply.data.length > 0) {
          const evt = event.parseEvent(reply.data, this.idSizes);
          if (evt) {
            return evt;
          }
        }
      } catch (err) {
        // If timeout, just return null
        if (err instanceof APIError && err.code === "debugger.timeout") {
          return null;
        }
        throw err;
      }
    }

    return null;
  }

  // ==================== Extended Interface ====================

  async eval(expression: string, threadId: string, frameIndex: number, options?: EvalOptions): Promise<EvalResult> {
    return evalExpression((fn) => this.executeCommand(fn), expression, threadId, frameIndex, options);
  }

  async getTypeInfo(typeName: string, includeFields?: boolean, includeTemplateArgs?: boolean): Promise<TypeInfo> {
    return getTypeInfoImpl((fn) => this.executeCommand(fn), typeName, includeFields, includeTemplateArgs);
  }

  async getSymbol(threadId: string, frameIndex: number, symbolName?: string, fuzzyMatch?: boolean): Promise<SymbolInfo> {
    return getSymbolImpl((fn) => this.executeCommand(fn), threadId, frameIndex, symbolName, fuzzyMatch);
  }

  async getTargetMetadata(): Promise<TargetMetadata> {
    if (!this.isConnected()) {
      throw new APIError(
        ErrorType.ConnectionError,
        ErrorCodes.ConnectionClosed,
        "Not connected",
      );
    }
    return getTargetMetadataImpl((fn) => this.executeCommand(fn));
  }

  async getThreadBatchInfo(threadId: string): Promise<ThreadBatchInfo> {
    return getThreadBatchInfoImpl((fn) => this.executeCommand(fn), threadId);
  }

  supportsFeature(feature: FeatureName): boolean {
    switch (feature) {
      case "eval":
        return true;
      case "enableDisableBreakpoint":
        return true;
      case "extendedBreakpointInfo":
        return true;
      case "targetMetadata":
        return true;
      case "typeInfo":
        return true;
      case "symbolInfo":
        return true;
      case "expandVariable":
        return true;
      case "threadBatchInfo":
        return true;
      default:
        return false;
    }
  }

  async resolvePerfTargetHint(): Promise<PerfTargetHint | null> {
    return {
      port: this.config.port,
      host: this.config.host,
      runtime: "jvm",
      source: "port",
    };
  }

  supportsPerf(): boolean {
    return true;
  }
}
