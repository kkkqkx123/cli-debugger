/**
 * BCC toolset helpers
 *
 * BCC ships Python-based one-shot tools (execsnoop, opensnoop,
 * biolatency, ...) under /usr/share/bcc/tools and /usr/sbin. The perf
 * domain only probes and runs them; it never installs anything.
 */

import fs from "node:fs/promises";
import { resolveExecutable } from "../runners/executable.js";
import type { ExternalCommandRunner } from "../runners/runner.js";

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
