/**
 * LLDB low-level primitives
 *
 * Watchpoints, memory access, register writes, instruction stepping,
 * disassembly, signal policy and core dumps. Extracted from LLDBClient so
 * these native-debugging primitives live in a focused module; the client
 * delegates to it and shares the bridge and connection guard.
 */

import type {
  WatchpointOptions,
  WatchpointInfo,
  MemoryReadOptions,
  MemoryReadResult,
  MemoryWriteOptions,
  MemoryWriteResult,
  DisassembleOptions,
  InstructionInfo,
  StepInstructionOptions,
  RegisterWriteOptions,
  RegisterWriteResult,
  SignalPolicyOptions,
  SignalPolicyResult,
  SaveCoreResult,
} from "../extended.js";
import type { LLDBBridge } from "./bridge.js";
import type {
  LLDBWatchpoint,
  LLDBInstruction,
  LLDBRegisterWriteResult,
  LLDBSignalPolicyResult,
  LLDBSaveCoreResult,
} from "./types.js";

/** Low-level LLDB primitives for the client */
export class LLDBLowLevel {
  constructor(
    private readonly bridge: LLDBBridge,
    private readonly ensureConnected: () => void,
  ) {}

  async setWatchpoint(options: WatchpointOptions): Promise<WatchpointInfo> {
    this.ensureConnected();
    const result = await this.bridge.call<LLDBWatchpoint>("setWatchpoint", {
      address: options.address,
      expression: options.expression,
      size: options.size,
      read: options.read,
      write: options.write,
      threadId: this.threadIdOrUndefined(options.threadId),
      frameIndex: options.frameIndex,
    });
    return this.lldbWatchpointToInfo(result);
  }

  async watchpoints(): Promise<WatchpointInfo[]> {
    this.ensureConnected();
    const result = await this.bridge.call<LLDBWatchpoint[]>("watchpoints", {});
    return result.map((watchpoint) => this.lldbWatchpointToInfo(watchpoint));
  }

  async removeWatchpoint(id: string): Promise<void> {
    this.ensureConnected();
    await this.bridge.call("removeWatchpoint", { id });
  }

  async readMemory(options: MemoryReadOptions): Promise<MemoryReadResult> {
    this.ensureConnected();
    return await this.bridge.call<MemoryReadResult>("readMemory", {
      address: options.address,
      expression: options.expression,
      size: options.size,
      threadId: this.threadIdOrUndefined(options.threadId),
      frameIndex: options.frameIndex,
    });
  }

  async writeMemory(options: MemoryWriteOptions): Promise<MemoryWriteResult> {
    this.ensureConnected();
    return await this.bridge.call<MemoryWriteResult>("writeMemory", {
      address: options.address,
      data: options.data,
      format: options.format,
    });
  }

  async disassemble(options: DisassembleOptions = {}): Promise<InstructionInfo[]> {
    this.ensureConnected();
    const result = await this.bridge.call<LLDBInstruction[]>("disassemble", {
      threadId: this.threadIdOrUndefined(options.threadId),
      frameIndex: options.frameIndex,
      startAddress: options.startAddress,
      count: options.count,
    });
    return result.map((instruction) => ({
      address: instruction.address,
      mnemonic: instruction.mnemonic,
      operands: instruction.operands,
      comment: instruction.comment ?? null,
      symbol: instruction.symbol ?? null,
      file: instruction.file ?? null,
      line: instruction.line ?? 0,
    }));
  }

  async stepInstruction(threadId: string, options: StepInstructionOptions = {}): Promise<void> {
    this.ensureConnected();
    await this.bridge.call("stepInstruction", {
      threadId: parseInt(threadId, 10),
      count: options.count,
      over: options.over,
    });
  }

  async writeRegister(options: RegisterWriteOptions): Promise<RegisterWriteResult> {
    this.ensureConnected();
    const result = await this.bridge.call<LLDBRegisterWriteResult>("writeRegister", {
      threadId: this.threadIdOrUndefined(options.threadId),
      frameIndex: options.frameIndex,
      name: options.name,
      value: options.value,
    });
    return {
      name: result.name,
      value: result.value,
      ...(result.previousValue === undefined || result.previousValue === null
        ? {}
        : { previousValue: result.previousValue }),
    };
  }

  async signalPolicy(options: SignalPolicyOptions): Promise<SignalPolicyResult> {
    this.ensureConnected();
    const result = await this.bridge.call<LLDBSignalPolicyResult>("signalPolicy", {
      signal: options.signal,
      action: options.action,
    });
    return {
      signal: result.signal,
      action: result.action as SignalPolicyResult["action"],
    };
  }

  async saveCore(path: string): Promise<SaveCoreResult> {
    this.ensureConnected();
    const result = await this.bridge.call<LLDBSaveCoreResult>("saveCore", { path });
    return { path: result.path, success: result.success };
  }

  private threadIdOrUndefined(threadId?: string): number | undefined {
    if (threadId === undefined || threadId === "") {
      return undefined;
    }
    const parsed = parseInt(threadId, 10);
    return Number.isNaN(parsed) ? undefined : parsed;
  }

  private lldbWatchpointToInfo(watchpoint: LLDBWatchpoint): WatchpointInfo {
    return {
      id: watchpoint.id,
      address: watchpoint.address,
      size: watchpoint.size,
      read: watchpoint.read,
      write: watchpoint.write,
      hitCount: watchpoint.hitCount,
      enabled: watchpoint.enabled,
    };
  }

}
