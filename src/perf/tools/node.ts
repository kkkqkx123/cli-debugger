/**
 * Node.js profiling toolchain helpers
 *
 * Covers launch-time flags (node --cpu-prof / --heap-prof / --trace-gc),
 * .cpuprofile file handling and JS target guards. Runtime CDP sampling
 * itself lives in api/node.ts on top of the shared CdpTransport.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { findExecutable } from "../capability.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { PerfTarget } from "../types/index.js";

/** Options for Node tool resolution */
export interface ResolveNodeOptions {
  toolPaths?: Record<string, string>;
}

/** Fail when the target is not a Node.js process */
export function ensureJsTarget(target: PerfTarget): void {
  if (target.remote === true && target.pid === 0 && !target.cdpEndpoint) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "Remote Node targets require a CDP endpoint",
      [
        "Pass --endpoint ws://host:port explicitly.",
        "Launch node with --inspect to expose the CDP endpoint.",
      ],
    );
  }
  if (
    target.runtime !== "js" &&
    target.runtime !== "unknown" &&
    target.cdpEndpoint === undefined
  ) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `Target ${target.pid} is not a Node.js process (runtime: ${target.runtime})`,
      [
        "Use the matching profiler for the target runtime.",
        "Resolve the target by PID so the runtime is detected.",
      ],
    );
  }
}

/** Locate the node executable */
export function resolveNodeExecutable(
  options: ResolveNodeOptions = {},
): string {
  return (
    findExecutable("node", {
      ...(options.toolPaths === undefined
        ? {}
        : { toolPaths: options.toolPaths }),
    }) ?? "node"
  );
}

/** Resolve the CDP WebSocket endpoint for a target */
export function resolveCdpEndpoint(
  target: PerfTarget,
  options: { cdpPort?: number } = {},
): string {
  if (target.cdpEndpoint !== undefined && target.cdpEndpoint.trim() !== "") {
    return target.cdpEndpoint;
  }
  const configured = process.env["DEBUGGER_PERF_NODE_INSPECTOR_PORT"];
  const port =
    options.cdpPort ??
    (configured !== undefined && configured.trim() !== ""
      ? Number.parseInt(configured, 10)
      : 9229);
  if (!Number.isInteger(port) || port <= 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid CDP inspector port: ${String(options.cdpPort)}`,
      ["Pass a positive integer inspector port."],
    );
  }
  return `ws://127.0.0.1:${port}`;
}

/** Find the newest .cpuprofile file in a directory */
export async function findLatestCpuProfile(dir: string): Promise<string> {
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `CPU profile directory is not readable: ${dir}`,
      ["Check that outputDir exists and is writable."],
      { cause: error },
    );
  }
  const profiles = entries
    .filter((entry) => entry.endsWith(".cpuprofile"))
    .sort()
    .reverse();
  const latest = profiles[0];
  if (latest === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      `No .cpuprofile files found in ${dir}`,
      [
        "Run node with --cpu-prof --cpu-prof-dir first.",
        "Check that the profiled process wrote its output.",
      ],
    );
  }
  return path.join(dir, latest);
}
