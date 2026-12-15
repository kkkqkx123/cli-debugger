/**
 * LLDB-specific type definitions
 */

import { z } from "zod";

// ==================== Configuration ====================

/** LLDB configuration schema */
export const LLDBConfigSchema = z.object({
  protocol: z.literal("lldb"),
  target: z.string().min(1),
  coreFile: z.string().optional(),
  pythonPath: z.string().optional(),
  attachPid: z.number().int().positive().optional(),
  waitFor: z.boolean().default(false),
  timeout: z.number().int().positive().default(30000),
  launchArgs: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  workingDir: z.string().optional(),
  stopAtEntry: z.boolean().default(false),
});

export type LLDBConfig = z.infer<typeof LLDBConfigSchema>;

// ==================== LLDB Types ====================

/** LLDB thread state */
export type LLDBThreadState =
  | "invalid"
  | "unloaded"
  | "connected"
  | "attaching"
  | "launching"
  | "stopped"
  | "running"
  | "stepping"
  | "crashed"
  | "detached"
  | "resuming"
  | "suspended";

/** LLDB stop reason */
export type LLDBStopReason =
  | "invalid"
  | "none"
  | "trace"
  | "breakpoint"
  | "watchpoint"
  | "signal"
  | "exception"
  | "exec"
  | "planComplete"
  | "threadExiting";

/** LLDB thread info (extended) */
export interface LLDBThreadInfo {
  id: number;
  name: string;
  state: LLDBThreadState;
  stopReason: LLDBStopReason;
  numFrames: number;
}

/** LLDB stack frame (extended) */
export interface LLDBStackFrame {
  id: number;
  location: string;
  file: string | null;
  line: number;
  column: number;
  method: string;
  module: string | null;
  address: number;
  isInlined: boolean;
}

/** LLDB variable kind */
export type LLDBVariableKind = "arg" | "local" | "field" | "result";

/** LLDB variable (extended) */
export interface LLDBVariable {
  name: string;
  type: string;
  value: string;
  kind: LLDBVariableKind;
  isPointer: boolean;
  isArray: boolean;
  isStruct: boolean;
  numChildren: number;
  isNil: boolean;
  objectDescription?: string | null;
  valueAsSigned?: number;
}

/** LLDB breakpoint (extended) */
export interface LLDBBreakpoint {
  id: string;
  internalId: number;
  locations: string[];
  enabled: boolean;
  hitCount: number;
  ignoreCount: number;
  condition: string | null;
}

/** LLDB event */
export interface LLDBEvent {
  type: string;
  state: LLDBThreadState;
  description: string;
}

// ==================== Extended Types ====================

/** Register information */
export interface LLDBRegister {
  name: string;
  value: string;
  type?: string;
  size?: number;
}

/** Register set */
export interface LLDBRegisterSet {
  name: string;
  registers: LLDBRegister[];
}

/** Process exit information */
export interface LLDBExitInfo {
  status: number | null;
  description: string | null;
  state: string;
}

/** Expression evaluation options */
export interface LLDBEvalOptions {
  timeout?: number; // milliseconds
  unwindOnError?: boolean;
  ignoreBreakpoints?: boolean;
  useDynamicTypes?: boolean; // Use dynamic type resolution
  tryAllThreads?: boolean; // Try evaluating in all threads
}

/** Target information */
export interface LLDBTargetInfo {
  executable: string | null;
  triple: string;
  numModules: number;
  numBreakpoints: number;
  byteOrder: string;
}

// ==================== P2 Feature Types ====================

/** LLDB breakpoint location (P2) */
export interface LLDBBreakpointLocation {
  id: number;
  address: number;
  file: string | null;
  line: number;
  column: number;
  enabled: boolean;
  resolved: boolean;
}

/** Target metadata (P2) */
export interface LLDBTargetMetadata {
  executable: string;
  triple: string;
  numModules: number;
  numSections: number;
  numSymbols: number;
}

/** Module info (P2) */
export interface LLDBModuleInfo {
  name: string;
  file: string;
  uuid: string;
  numSections: number;
  numSymbols: number;
}

/** Symbol info (P2) */
export interface LLDBSymbolInfo {
  name: string;
  type: "code" | "data" | "debug" | "other";
  address: number;
  size: number;
  module: string | null;
  numMatches?: number; // Number of matches when using fuzzy search
}

/** Type info (P2) */
export interface LLDBTypeInfo {
  name: string;
  basicType: string;
  byteSize: number;
  isPointer: boolean;
  isReference: boolean;
  isArray: boolean;
  isStruct: boolean;
  isClass: boolean;
  isUnion: boolean;
  isTypedef: boolean;
  isEnumeration: boolean;
  numChildren: number;
  numTemplateArgs: number;
  displayTypeName: string;
  byteAlign: number;
  templateArgs?: Array<{
    index: number;
    name: string;
    type: string;
  }>;
  fields?: Array<{
    name: string;
    type: string;
    byteOffset: number;
    isBitfield: boolean;
    isBaseClass: boolean;
    bitfieldSizeInBits: number | null;
  }>;
  baseClasses?: Array<{
    name: string;
    type: string;
    byteOffset: number;
  }>;
  enumValues?: Array<{
    name: string;
    value: number;
  }>;
}

/** Thread batch info (P2) */
export interface LLDBThreadBatchInfo {
  addresses: number[];
  modules: string[];
  symbols: string[];
  files: string[];
  lines: number[];
  functions: string[];
}

/** Process I/O result (P2) */
export interface LLDBProcessIOResult {
  bytesRead: number;
  data: string; // Base64 encoded
}

/** Regex breakpoint options (P2) */
export interface LLDBRegexBreakpointOptions {
  pattern: string;
  file?: string;
  condition?: string;
  ignoreCount?: number;
}

/** LLDB hardware watchpoint (native) */
export interface LLDBWatchpoint {
  id: string;
  internalId: number;
  address: number;
  size: number;
  read: boolean;
  write: boolean;
  hitCount: number;
  enabled: boolean;
}

/** LLDB memory read result (data is base64, plus a hex view) */
export interface LLDBMemoryReadResult {
  address: number;
  requestedSize: number;
  bytesRead: number;
  data: string;
  hex: string;
}

/** LLDB memory write result */
export interface LLDBMemoryWriteResult {
  address: number;
  bytesWritten: number;
}

/** LLDB disassembled instruction */
export interface LLDBInstruction {
  address: number;
  mnemonic: string;
  operands: string;
  comment?: string | null;
  symbol?: string | null;
  file?: string | null;
  line?: number;
}

/** LLDB register write result (native) */
export interface LLDBRegisterWriteResult {
  name: string;
  value: string;
  previousValue?: string | null;
}

/** LLDB signal policy result (native) */
export interface LLDBSignalPolicyResult {
  signal: string;
  action: string;
}

/** LLDB save-core result (native) */
export interface LLDBSaveCoreResult {
  path: string;
  success: boolean;
}

// ==================== Bridge Types ====================

/** Bridge request */
export interface BridgeRequest {
  id: number;
  method: string;
  params: unknown;
}

/** Bridge response (success) */
export interface BridgeSuccessResponse {
  id: number;
  result: unknown;
}

/** Bridge response (error) */
export interface BridgeErrorResponse {
  id: number;
  error: {
    code: string;
    message: string;
  };
}

export type BridgeResponse = BridgeSuccessResponse | BridgeErrorResponse;

/** Bridge error codes */
export const BridgeErrorCodes = {
  PARSE_ERROR: "PARSE_ERROR",
  UNKNOWN_METHOD: "UNKNOWN_METHOD",
  INVALID_INPUT: "INVALID_INPUT",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  NO_TARGET: "NO_TARGET",
  NO_PROCESS: "NO_PROCESS",
  TARGET_NOT_FOUND: "TARGET_NOT_FOUND",
  CREATE_TARGET_FAILED: "CREATE_TARGET_FAILED",
  LOAD_CORE_FAILED: "LOAD_CORE_FAILED",
  ATTACH_FAILED: "ATTACH_FAILED",
  LAUNCH_FAILED: "LAUNCH_FAILED",
  THREAD_NOT_FOUND: "THREAD_NOT_FOUND",
  FRAME_NOT_FOUND: "FRAME_NOT_FOUND",
  BREAKPOINT_NOT_FOUND: "BREAKPOINT_NOT_FOUND",
  BREAKPOINT_FAILED: "BREAKPOINT_FAILED",
  VARIABLE_NOT_FOUND: "VARIABLE_NOT_FOUND",
  EVAL_FAILED: "EVAL_FAILED",
  WATCHPOINT_FAILED: "WATCHPOINT_FAILED",
  WATCHPOINT_NOT_FOUND: "WATCHPOINT_NOT_FOUND",
  MEMORY_READ_FAILED: "MEMORY_READ_FAILED",
  MEMORY_WRITE_FAILED: "MEMORY_WRITE_FAILED",
} as const;

export type BridgeErrorCode =
  (typeof BridgeErrorCodes)[keyof typeof BridgeErrorCodes];

/** P2 Bridge error codes */
export const P2BridgeErrorCodes = {
  MODULE_NOT_FOUND: "MODULE_NOT_FOUND",
  SYMBOL_NOT_FOUND: "SYMBOL_NOT_FOUND",
  TYPE_NOT_FOUND: "TYPE_NOT_FOUND",
  IO_ERROR: "IO_ERROR",
  REGEX_INVALID: "REGEX_INVALID",
} as const;

export type P2BridgeErrorCode =
  (typeof P2BridgeErrorCodes)[keyof typeof P2BridgeErrorCodes];
