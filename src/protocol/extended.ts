/**
 * Extended DebugProtocol interface for advanced features
 * 
 * This file extends the base DebugProtocol interface with optional advanced features.
 * Not all protocols support all features, and implementations should throw appropriate
 * errors when unsupported features are called.
 */

import type { DebugProtocol } from "./base.js";
import type { Variable } from "../types/debug.js";

/**
 * Expression evaluation options
 */
export interface EvalOptions {
  timeout?: number;
  unwindOnError?: boolean;
  ignoreBreakpoints?: boolean;
  /** Resolve dynamic (runtime) types instead of the static type */
  useDynamicTypes?: boolean;
  /** Fall back to evaluating in other threads when the current one fails */
  tryAllThreads?: boolean;
}

/**
 * Expression evaluation result
 */
export interface EvalResult {
  value: unknown;
  type: string;
  error?: string;
}

/**
 * Extended breakpoint info
 */
export interface ExtendedBreakpointInfo {
  id: string;
  location: string;
  enabled: boolean;
  hitCount: number;
  ignoreCount: number;
  condition: string | null;
}

/**
 * Type information
 */
export interface TypeInfo {
  name: string;
  byteSize: number;
  isPointer: boolean;
  isArray: boolean;
  isStruct: boolean;
  isClass: boolean;
  isUnion: boolean;
  isEnumeration: boolean;
  numTemplateArgs: number;
  templateArgs: string[];
  fields: FieldInfo[];
  baseClasses: string[];
  enumValues: EnumValue[];
}

/**
 * Field information
 */
export interface FieldInfo {
  name: string;
  typeName: string;
  offset: number;
  byteSize: number;
  isStatic: boolean;
}

/**
 * Enum value
 */
export interface EnumValue {
  name: string;
  value: bigint;
}

/**
 * Symbol information
 */
export interface SymbolInfo {
  name: string;
  type: "code" | "data" | "debug" | "other";
  address: number;
  size: number;
  module: string | null;
}

/**
 * Target metadata
 */
export interface TargetMetadata {
  executable: string;
  triple: string;
  numModules: number;
  numSections: number;
  numSymbols: number;
}

/**
 * Thread batch information (optimized)
 */
export interface ThreadBatchInfo {
  threadId: string;
  functions: string[];
  files: string[];
  lines: number[];
  addresses: bigint[];
  modules: string[];
}

/**
 * Expanded variable with recursive children (for expandVariable)
 */
export interface ExpandedVariable {
  name: string;
  type: string;
  value: unknown;
  isPrimitive: boolean;
  isNull: boolean;
  objectId?: string; // Only set for non-primitive fields that can be further expanded
  children?: ExpandedVariable[];
}

/**
 * Watchpoint creation options (native hardware data breakpoints)
 */
export interface WatchpointOptions {
  /** Absolute address to watch */
  address?: number;
  /** Expression resolved in the current frame (ignored when address is set) */
  expression?: string;
  /** Number of bytes to watch (1-8, default 4) */
  size?: number;
  /** Stop on reads */
  read?: boolean;
  /** Stop on writes (default true) */
  write?: boolean;
  /** Thread context for expression resolution */
  threadId?: string;
  /** Frame context for expression resolution */
  frameIndex?: number;
}

/**
 * Watchpoint information
 */
export interface WatchpointInfo {
  id: string;
  address: number;
  size: number;
  read: boolean;
  write: boolean;
  hitCount: number;
  enabled: boolean;
}

/**
 * Memory read options
 */
export interface MemoryReadOptions {
  /** Absolute address (mutually exclusive with expression) */
  address?: number;
  /** Expression resolved in the current frame */
  expression?: string;
  /** Number of bytes to read */
  size: number;
  /** Thread context for expression resolution */
  threadId?: string;
  /** Frame context for expression resolution */
  frameIndex?: number;
}

/**
 * Memory read result (data is base64 encoded, plus a hex view)
 */
export interface MemoryReadResult {
  address: number;
  requestedSize: number;
  bytesRead: number;
  data: string;
  hex: string;
}

/**
 * Memory write options; data is base64 by default, or hex/utf8
 */
export interface MemoryWriteOptions {
  address: number;
  data: string;
  format?: "base64" | "hex" | "utf8";
}

/**
 * Memory write result
 */
export interface MemoryWriteResult {
  address: number;
  bytesWritten: number;
}

/**
 * Disassemble options
 */
export interface DisassembleOptions {
  threadId?: string;
  frameIndex?: number;
  /** Start address (defaults to the current frame PC) */
  startAddress?: number;
  /** Number of instructions to disassemble (default 10) */
  count?: number;
}

/**
 * One disassembled instruction
 */
export interface InstructionInfo {
  address: number;
  mnemonic: string;
  operands: string;
  comment?: string | null;
  symbol?: string | null;
  file?: string | null;
  line?: number;
}

/**
 * Instruction step options
 */
export interface StepInstructionOptions {
  /** Number of instructions to step (default 1) */
  count?: number;
  /** Step over calls instead of into them */
  over?: boolean;
}

/**
 * Register write options (native)
 */
export interface RegisterWriteOptions {
  /** Register name, e.g. "pc", "x0", "rax" */
  name: string;
  /** New value as an expression string, e.g. "0x401000" or "42" */
  value: string;
  /** Thread context */
  threadId?: string;
  /** Frame context (default 0) */
  frameIndex?: number;
}

/**
 * Register write result
 */
export interface RegisterWriteResult {
  name: string;
  value: string;
  previousValue?: string;
}

/**
 * Signal handling actions
 */
export type SignalAction = "stop" | "pass" | "notify" | "ignore";

/**
 * Signal policy options (native)
 */
export interface SignalPolicyOptions {
  /** Signal name (e.g. "SIGINT", "INT") or number */
  signal: string | number;
  /** How the debugger/target should treat the signal */
  action: SignalAction;
}

/**
 * Signal policy result
 */
export interface SignalPolicyResult {
  signal: string;
  action: SignalAction;
}

/**
 * Save core result
 */
export interface SaveCoreResult {
  path: string;
  success: boolean;
}

/**
 * Register set (name plus register values)
 */
export interface RegisterInfo {
  name: string;
  value: string;
  type?: string;
  size?: number;
}

/**
 * One register set
 */
export interface RegisterSet {
  name: string;
  registers: RegisterInfo[];
}

/**
 * Loaded module information
 */
export interface ModuleInfo {
  name: string;
  file: string;
  uuid: string;
  numSections: number;
  numSymbols: number;
}

/**
 * Extended DebugProtocol interface
 * 
 * This interface extends the base DebugProtocol with optional advanced features.
 * All methods in this interface are optional; implementations should throw
 * APIError with UnsupportedOperation when a feature is not supported.
 */
export interface ExtendedDebugProtocol extends DebugProtocol {
  /**
   * Expression evaluation (optional)
   * @param expression - Expression to evaluate
   * @param threadId - Thread ID for evaluation
   * @param frameIndex - Stack frame index
   * @param options - Evaluation options
   * @returns Expression evaluation result
   */
  eval?(expression: string, threadId: string, frameIndex: number, options?: EvalOptions): Promise<EvalResult>;

  /**
   * Enable breakpoint (optional)
   * @param id - Breakpoint ID
   */
  enableBreakpoint?(id: string): Promise<void>;

  /**
   * Disable breakpoint (optional)
   * @param id - Breakpoint ID
   */
  disableBreakpoint?(id: string): Promise<void>;

  /**
   * Get extended breakpoint info (optional)
   * @param id - Breakpoint ID
   * @returns Extended breakpoint information
   */
  getBreakpointInfo?(id: string): Promise<ExtendedBreakpointInfo>;

  /**
   * Get type information (optional)
   * @param typeName - Type name
   * @param includeFields - Include field information
   * @param includeTemplateArgs - Include template arguments
   * @returns Type information
   */
  getTypeInfo?(typeName: string, includeFields?: boolean, includeTemplateArgs?: boolean): Promise<TypeInfo>;

  /**
   * Get symbol information (optional)
   * @param threadId - Thread ID (for context)
   * @param frameIndex - Stack frame index (for context)
   * @param symbolName - Symbol name to search (optional)
   * @param fuzzyMatch - Enable fuzzy matching (optional)
   * @returns Symbol information
   */
  getSymbol?(threadId: string, frameIndex: number, symbolName?: string, fuzzyMatch?: boolean): Promise<SymbolInfo>;

  /**
   * Get target metadata (optional)
   * @returns Target metadata
   */
  getTargetMetadata?(): Promise<TargetMetadata>;

  /**
   * Get thread batch information (optional, optimized)
   * @param threadId - Thread ID
   * @returns Batch thread information
   */
  getThreadBatchInfo?(threadId: string): Promise<ThreadBatchInfo>;

  /**
   * Recursively expand variable fields (optional)
   * @param objectId - Object ID to expand (format depends on protocol)
   * @param depth - Maximum expansion depth (default: 1, meaning only direct fields)
   * @returns Expanded variable tree
   */
  expandVariable?(objectId: string, depth?: number): Promise<ExpandedVariable[]>;

  /**
   * Create a hardware watchpoint on an address or variable (optional)
   * @param options - Watchpoint options
   * @returns Created watchpoint
   */
  setWatchpoint?(options: WatchpointOptions): Promise<WatchpointInfo>;

  /**
   * List active watchpoints (optional)
   * @returns Active watchpoints
   */
  watchpoints?(): Promise<WatchpointInfo[]>;

  /**
   * Remove a watchpoint by id (optional)
   * @param id - Watchpoint ID
   */
  removeWatchpoint?(id: string): Promise<void>;

  /**
   * Read process memory (optional)
   * @param options - Memory read options
   * @returns Memory read result
   */
  readMemory?(options: MemoryReadOptions): Promise<MemoryReadResult>;

  /**
   * Write process memory (optional)
   * @param options - Memory write options
   * @returns Memory write result
   */
  writeMemory?(options: MemoryWriteOptions): Promise<MemoryWriteResult>;

  /**
   * Disassemble instructions around a frame or address (optional)
   * @param options - Disassemble options
   * @returns Disassembled instructions
   */
  disassemble?(options: DisassembleOptions): Promise<InstructionInfo[]>;

  /**
   * Step one or more machine instructions (optional)
   * @param threadId - Thread ID
   * @param options - Instruction step options
   */
  stepInstruction?(threadId: string, options?: StepInstructionOptions): Promise<void>;

  /**
   * Write a register value in a frame (optional, native)
   * @param options - Register write options
   * @returns Register write result
   */
  writeRegister?(options: RegisterWriteOptions): Promise<RegisterWriteResult>;

  /**
   * Apply a stop/pass/notify/ignore policy for one signal (optional, native)
   * @param options - Signal policy options
   * @returns Signal policy result
   */
  signalPolicy?(options: SignalPolicyOptions): Promise<SignalPolicyResult>;

  /**
   * Save the current process image to a core file (optional, native)
   * @param path - Destination core file path
   * @returns Save core result
   */
  saveCore?(path: string): Promise<SaveCoreResult>;

  /**
   * List register sets for a frame (optional)
   * @param threadId - Thread ID
   * @param frameIndex - Stack frame index
   * @returns Register sets
   */
  registers?(threadId: string, frameIndex: number): Promise<RegisterSet[]>;

  /**
   * List loaded modules (optional)
   * @returns Loaded modules
   */
  getModules?(): Promise<ModuleInfo[]>;

  /**
   * Resolve a variable by member/index path in a frame (optional)
   * @param threadId - Thread ID
   * @param frameIndex - Stack frame index
   * @param path - Variable path, e.g. `obj->field` or `arr[0]`
   * @returns Variable information
   */
  getVariableByPath?(threadId: string, frameIndex: number, path: string): Promise<Variable>;

  /**
   * Reverse execution: continue backwards to the previous stop (optional)
   * @param threadId - Thread ID for reverse continue
   */
  reverseContinue?(threadId: string): Promise<void>;

  /**
   * Reverse execution: step backwards one line (optional)
   * @param threadId - Thread ID for step back
   */
  stepBack?(threadId: string): Promise<void>;

  /**
   * Check if a feature is supported (optional)
   * @param feature - Feature name
   * @returns True if the feature is supported
   */
  supportsFeature?(feature: string): boolean;
}

/**
 * Feature names for capability checking
 */
export const FeatureNames = {
  Eval: "eval",
  EnableDisableBreakpoint: "enableDisableBreakpoint",
  ExtendedBreakpointInfo: "extendedBreakpointInfo",
  TypeInfo: "typeInfo",
  SymbolInfo: "symbolInfo",
  TargetMetadata: "targetMetadata",
  ThreadBatchInfo: "threadBatchInfo",
  ExpandVariable: "expandVariable",
  Watchpoint: "watchpoint",
  Memory: "memory",
  Disassemble: "disassemble",
  InstructionStep: "instructionStep",
  RegisterWrite: "registerWrite",
  SignalPolicy: "signalPolicy",
  SaveCore: "saveCore",
  Reverse: "reverse",
} as const;

export type FeatureName = typeof FeatureNames[keyof typeof FeatureNames];

/**
 * Helper function to check if a protocol supports a feature
 */
export function hasFeature(protocol: ExtendedDebugProtocol, feature: FeatureName): boolean {
  if (typeof protocol.supportsFeature === "function") {
    return protocol.supportsFeature(feature);
  }

  switch (feature) {
    case FeatureNames.Eval:
      return typeof protocol.eval === "function";
    case FeatureNames.EnableDisableBreakpoint:
      return typeof protocol.enableBreakpoint === "function" ||
             typeof protocol.disableBreakpoint === "function";
    case FeatureNames.ExtendedBreakpointInfo:
      return typeof protocol.getBreakpointInfo === "function";
    case FeatureNames.TypeInfo:
      return typeof protocol.getTypeInfo === "function";
    case FeatureNames.SymbolInfo:
      return typeof protocol.getSymbol === "function";
    case FeatureNames.TargetMetadata:
      return typeof protocol.getTargetMetadata === "function";
    case FeatureNames.ThreadBatchInfo:
      return typeof protocol.getThreadBatchInfo === "function";
    case FeatureNames.ExpandVariable:
      return typeof protocol.expandVariable === "function";
    case FeatureNames.Watchpoint:
      return typeof protocol.setWatchpoint === "function";
    case FeatureNames.Memory:
      return typeof protocol.readMemory === "function" &&
             typeof protocol.writeMemory === "function";
    case FeatureNames.Disassemble:
      return typeof protocol.disassemble === "function";
    case FeatureNames.InstructionStep:
      return typeof protocol.stepInstruction === "function";
    case FeatureNames.RegisterWrite:
      return typeof protocol.writeRegister === "function";
    case FeatureNames.SignalPolicy:
      return typeof protocol.signalPolicy === "function";
    case FeatureNames.SaveCore:
      return typeof protocol.saveCore === "function";
    case FeatureNames.Reverse:
      return typeof protocol.reverseContinue === "function" ||
             typeof protocol.stepBack === "function";
    default:
      return false;
  }
}
