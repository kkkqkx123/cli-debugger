/**
 * Metadata type definitions
 * Types for protocol version and capabilities
 */

/** Version information */
export interface VersionInfo {
  protocolVersion: string;
  runtimeVersion: string;
  runtimeName: string;
  description: string;
}

/** Plugin capabilities statement */
export interface Capabilities {
  supportsVersion: boolean;
  supportsThreads: boolean;
  supportsStack: boolean;
  supportsLocals: boolean;
  supportsBreakpoints: boolean;
  supportsSuspend: boolean;
  supportsResume: boolean;
  supportsStep: boolean;
  supportsCont: boolean;
  supportsNext: boolean;
  supportsFinish: boolean;
  supportsEvents: boolean;
  supportsWatchMode: boolean;
  supportsStreaming: boolean;
  /** Hardware watchpoints (data breakpoints) are available */
  supportsWatchpoint?: boolean;
  /** Reading and writing process memory is available */
  supportsMemory?: boolean;
  /** Disassembling code at an address/frame is available */
  supportsDisassemble?: boolean;
  /** Instruction-level stepping (si/ni) is available */
  supportsInstructionStep?: boolean;
  /** Writing registers (including the program counter) is available */
  supportsRegisterWrite?: boolean;
}
