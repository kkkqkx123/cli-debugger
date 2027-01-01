/**
 * BCC toolset helpers
 *
 * BCC ships Python-based one-shot tools (execsnoop, opensnoop,
 * biolatency, ...) under /usr/share/bcc/tools and /usr/sbin. The perf
 * domain only probes and runs them; it never installs anything.
 */

import fs from "node:fs/promises";
import { resolveExecutable } from "../runners/executable.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { CommandResult } from "../types/index.js";

/** Common BCC tool directories on Linux distributions */
export const BCC_TOOL_DIRS = [
  "/usr/share/bcc/tools",
  "/usr/local/share/bcc/tools",
  "/usr/sbin",
  "/usr/local/bin",
] as const;

/** Options for BCC tool resolution */
export interface BccToolOptions {
  toolPaths?: Record<string, string>;
  runner?: ExternalCommandRunner;
}

/**
 * Resolve a BCC tool to an executable path.
 *
 * toolPaths["<tool>"] wins first, then the BCC tool directories, then
 * PATH (some distributions ship them as commands).
 */
export async function resolveBccTool(
  tool: string,
  options: BccToolOptions = {},
): Promise<string | undefined> {
  if (/[^a-z0-9_-]/i.test(tool)) {
    // Tool names are directory entries; reject path-like values.
    return undefined;
  }
  const explicit = options.toolPaths?.[tool];
  if (explicit !== undefined && explicit !== "") {
    return explicit;
  }
  for (const dir of BCC_TOOL_DIRS) {
    const candidate = `${dir}/${tool}`;
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try the next directory.
    }
  }
  return resolveExecutable(tool, {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

/** Options shared by BCC tool invocations */
export interface BccRunOptions {
  timeout?: number;
  maxOutputBytes?: number;
  runner?: ExternalCommandRunner;
}

/**
 * Validate a bare bcc tool name. Rejects empty strings and path-like values so
 * a caller cannot smuggle in an arbitrary executable.
 */
export function isValidBccToolName(tool: string): boolean {
  return tool.trim() !== "" && !tool.includes("/") && !tool.includes("..");
}

/** Run a bcc tool attached to a target (argv-style) and wait for it to exit */
export async function runBccAttach(
  executable: string,
  args: string[],
  options: BccRunOptions = {},
): Promise<CommandResult> {
  const runner = options.runner ?? new LocalCommandRunner();
  return runner.run(executable, args, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    rawArgs: true,
  });
}

/**
 * Run a bcc tool for a bounded sampling window, then cancel it. Used by the
 * syscall tracer path where a duration (not a PID) defines the window.
 */
export async function runBccSample(
  executable: string,
  args: string[],
  options: BccRunOptions & { durationMs?: number } = {},
): Promise<CommandResult> {
  const runner = options.runner ?? new LocalCommandRunner();
  const handle = await runner.runAsync(executable, args, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    rawArgs: true,
  });
  await new Promise((resolve) => setTimeout(resolve, options.durationMs ?? 5000));
  await handle.cancel();
  return handle.wait();
}
