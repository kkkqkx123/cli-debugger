/**
 * Perf tool registry
 *
 * Mirrors the protocol registry semantics: tools are registered by name,
 * duplicates are rejected, and third parties may register custom tools.
 */

import { PerfError, PerfErrorCode } from "./errors.js";
import type { PerfTool } from "./interface.js";

const registry = new Map<string, PerfTool>();

/** Register a perf tool plugin */
export function registerPerfTool(name: string, tool: PerfTool): void {
  if (!name || name.trim() === "") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Perf tool name cannot be empty",
      ["Provide a non-empty tool name."],
    );
  }
  if (!tool || typeof tool.check !== "function" || typeof tool.run !== "function") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid perf tool definition for '${name}'`,
      ["A perf tool must implement check() and run()."],
    );
  }
  if (registry.has(name)) {
    throw new PerfError(
      PerfErrorCode.AlreadyRegistered,
      `Perf tool '${name}' is already registered`,
      [`Unregister '${name}' before registering it again.`],
    );
  }
  registry.set(name, tool);
}

/** Unregister a perf tool */
export function unregisterPerfTool(name: string): boolean {
  return registry.delete(name);
}

/** Get a registered perf tool */
export function getPerfTool(name: string): PerfTool | undefined {
  return registry.get(name);
}

/** Check whether a perf tool is registered */
export function hasPerfTool(name: string): boolean {
  return registry.has(name);
}

/** List all registered perf tools */
export function listPerfTools(): PerfTool[] {
  return [...registry.values()];
}

/** List all registered perf tool names */
export function listPerfToolNames(): string[] {
  return [...registry.keys()];
}

/** Remove all registered perf tools (tests only) */
export function clearPerfTools(): void {
  registry.clear();
}