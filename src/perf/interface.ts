/**
 * Perf tool plugin contract
 */

import type { CommandResult, PerfOverhead, PerfTarget } from "./types/index.js";

/** Options passed to a tool availability check */
export interface ToolCheckOptions {
  target?: PerfTarget;
  /** JDK home used to locate version-matched JDK tools */
  jdkHome?: string;
  /** Explicit tool path overrides */
  toolPaths?: Record<string, string>;
}

/** Result of a tool availability check */
export interface ToolAvailability {
  available: boolean;
  /** Resolved absolute executable path */
  path?: string;
  /** Why the tool is unavailable */
  reason?: string;
  /** Suggested fixes for the user */
  suggestions: string[];
}

/** Request passed to a tool execution */
export interface ToolRequest {
  target?: PerfTarget;
  args: string[];
  timeout?: number;
  allowDestructive?: boolean;
  /** Skip the argument whitelist for script-style tools; still no shell */
  rawArgs?: boolean;
  /** Maximum captured bytes per stream */
  maxOutputBytes?: number;
  /** Explicit executable path overrides */
  toolPaths?: Record<string, string>;
}

/** A performance tool plugin */
export interface PerfTool {
  /** Tool identifier, e.g. "jmap", "jstack", "perf" */
  name: string;
  /** Supported platforms: linux / darwin / win32 / any */
  platforms: string[];
  /** Production overhead level */
  overhead: PerfOverhead;
  /** Detect whether the tool is available and permitted */
  check(options?: ToolCheckOptions): Promise<ToolAvailability>;
  /** Execute the tool and return the raw command result */
  run(request: ToolRequest): Promise<CommandResult>;
}