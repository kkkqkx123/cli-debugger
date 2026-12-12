/**
 * SDK launch and attach configuration
 *
 * Normalizes user-facing launch/attach options into a DebugConfig and wraps
 * the daemon target launcher so the SDK can own the spawned process.
 */

import type { DebugConfig } from "../types/config.js";
import {
  DebugConfigSchema,
  DEFAULT_DEBUG_HOST,
  DEFAULT_DEBUG_TIMEOUT,
  isLoopbackHost,
  resolveProtocolDefaultPort,
} from "../types/config.js";
import type { SourceMap } from "../types/config.js";
import { launchTarget } from "../daemon/launch.js";
import type { TargetController } from "../daemon/backend.js";
import { detectProtocol } from "./config/presets.js";
import { inputError, ErrorCodes } from "../protocol/errors.js";

/** Options for starting a debug target from the SDK */
export interface LaunchOptions {
  /** Protocol name; auto-detected from program when omitted */
  protocol?: string;
  /** Program, script, class or binary to debug */
  program: string;
  /** Program arguments
   * @deprecated Use `launchArgs` (same behavior). Removed in the next major version.
   */
  args?: string[];
  /** Alias for args */
  launchArgs?: string[];
  host?: string;
  port?: number;
  timeoutMs?: number;
  /** @deprecated Use `timeoutMs`. Milliseconds; kept for backward compatibility. */
  timeout?: number;
  cwd?: string;
  env?: Record<string, string>;
  /** Custom command used to start the target/adapter */
  launchCommand?: string;
  /** DAP launch configuration merged into the adapter request */
  launchConfig?: Record<string, unknown>;
  /** LLDB target executable */
  target?: string;
  /** Remote to local path prefix mapping for source display */
  sourceMap?: SourceMap;
  /**
   * Host the session in a persistent daemon instead of the SDK process.
   * Pass an object to control the socket path / auto-start behavior.
   */
  daemon?: boolean | { socketPath?: string; autoStart?: boolean };
  [key: string]: unknown;
}

/** Options for attaching to an already running debug endpoint */
export interface AttachOptions {
  /** Protocol name */
  protocol?: string;
  host?: string;
  port?: number;
  timeoutMs?: number;
  /** @deprecated Use `timeoutMs`. Milliseconds; kept for backward compatibility. */
  timeout?: number;
  /** Remote to local path prefix mapping for source display */
  sourceMap?: SourceMap;
  /** PID for process attach; only supported by LLDB */
  pid?: number;
  /** LLDB target executable (required for LLDB attach) */
  target?: string;
  /** Host the session in a persistent daemon instead of the SDK process */
  daemon?: boolean | { socketPath?: string; autoStart?: boolean };
  [key: string]: unknown;
}

/** Resolve the protocol for a launch request */
export function resolveLaunchProtocol(options: LaunchOptions): string {
  if (options.protocol !== undefined && options.protocol.length > 0) {
    return options.protocol;
  }
  const detected = detectProtocol(options.program);
  if (detected === undefined) {
    throw inputError(
      ErrorCodes.InvalidInput,
      `Cannot detect a debug protocol for '${options.program}'. Pass protocol explicitly.`,
    );
  }
  return detected;
}

/**
 * Normalize launch options into a validated configuration.
 * @param options - User-provided launch options
 * @returns Validated DebugConfig carrying protocol-specific extras
 */
export function normalizeLaunchConfig(options: LaunchOptions): DebugConfig {
  const program = options.program;
  if (typeof program !== "string" || program.length === 0) {
    throw inputError(ErrorCodes.InvalidInput, "Launch requires a non-empty 'program' option");
  }

  const protocol = resolveLaunchProtocol(options);
  if (options.host !== undefined && !isLoopbackHost(options.host) && options.launchCommand === undefined) {
    throw inputError(
      ErrorCodes.InvalidInput,
      `Launch with a remote host '${options.host}' is not supported; start the target on the remote host and use attach, or connect via port forwarding to a loopback address`,
    );
  }
  const launchArgs = options.args ?? options.launchArgs;
  const config: Record<string, unknown> = {
    ...options,
    protocol,
    host: options.host ?? DEFAULT_DEBUG_HOST,
    port: options.port ?? resolveProtocolDefaultPort(protocol),
    timeout: options.timeoutMs ?? options.timeout ?? DEFAULT_DEBUG_TIMEOUT,
    program,
    launch: true,
  };

  if (launchArgs !== undefined) {
    config["launchArgs"] = launchArgs;
  }
  if (protocol === "lldb" && config["target"] === undefined) {
    config["target"] = program;
  }

  return DebugConfigSchema.parse(config);
}

/**
 * Normalize attach options into a validated configuration.
 * @param options - User-provided attach options
 * @returns Validated DebugConfig carrying protocol-specific extras
 */
export function normalizeAttachConfig(options: AttachOptions): DebugConfig {
  const protocol = options.protocol;
  if (protocol === undefined || protocol.length === 0) {
    throw inputError(ErrorCodes.InvalidInput, "Attach requires a protocol");
  }

  const config: Record<string, unknown> = {
    ...options,
    protocol,
    host: options.host ?? DEFAULT_DEBUG_HOST,
    port: options.port ?? resolveProtocolDefaultPort(protocol),
    timeout: options.timeoutMs ?? options.timeout ?? DEFAULT_DEBUG_TIMEOUT,
    launch: false,
  };

  if (options.pid !== undefined) {
    if (!Number.isInteger(options.pid) || options.pid <= 0) {
      throw inputError(ErrorCodes.InvalidInput, "Attach pid must be a positive integer");
    }
    if (protocol !== "lldb") {
      throw inputError(
        ErrorCodes.InvalidInput,
        `PID attach is only supported by lldb; for '${protocol}' start the debugger manually and connect via host/port`,
      );
    }
    config["attachPid"] = options.pid;
  }

  if (protocol === "lldb" && typeof config["target"] !== "string") {
    throw inputError(ErrorCodes.InvalidInput, "LLDB attach requires a 'target' executable path");
  }

  return DebugConfigSchema.parse(config);
}

/** Start a managed target for a launch configuration */
export function launchManagedTarget(config: DebugConfig): Promise<TargetController | null> {
  return launchTarget(config);
}