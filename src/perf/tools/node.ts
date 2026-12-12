/**
 * Node.js profiling toolchain helpers
 *
 * Covers launch-time flags (node --cpu-prof / --heap-prof / --trace-gc),
 * .cpuprofile file handling and JS target guards. Runtime CDP sampling
 * itself lives in api/node.ts on top of the shared CdpTransport.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findExecutable } from "../capability.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { resolveExecutable } from "../runners/executable.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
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

/** Options for running a command under node --prof */
export interface RunNodeProfOptions {
  timeout?: number;
  toolPaths?: Record<string, string>;
  runner?: ExternalCommandRunner;
}

/** Run a command under `node --prof` and return `--prof-process` text */
export async function runNodeProf(
  command: string[],
  options: RunNodeProfOptions = {},
): Promise<{ processedOutput: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "node.prof requires a command to profile",
      ["Pass the script and its arguments, e.g. ['app.js']."],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  const remote = options.runner !== undefined;
  const first = path.basename(command[0] ?? "").replace(/\.exe$/i, "");
  const isNode = first === "node";
  const executable = isNode
    ? (command[0] ?? "node")
    : resolveExecutable("node", {
        ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
        ...(options.runner === undefined ? {} : { runner: options.runner }),
      });
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'node' was not found",
      [
        "Install Node.js and make sure it is on PATH.",
        'Set plugins.perf.toolPaths["node-prof"] to the node executable.',
        "Use node.cpu (CDP) when launching with --prof is not possible.",
      ],
    );
  }
  const dir = remote
    ? `/tmp/node-prof-${Date.now()}`
    : await fs.mkdtemp(path.join(os.tmpdir(), "node-prof-"));
  if (remote) {
    await runner.run("sh", ["-c", `mkdir -p '${dir}'`], { timeout: 5000 });
  }
  const args = isNode ? ["--prof", ...command.slice(1)] : ["--prof", ...command];
  const run = await runner.run(executable, args, {
    timeout: options.timeout ?? 120000,
    cwd: dir,
    rawArgs: true,
  });
  if (run.exitCode !== 0) {
    const detail = run.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `node --prof failed${detail === "" ? "" : `: ${detail}`}`,
      ["Verify the script runs standalone before profiling it."],
    );
  }
  const names = remote
    ? (await runner.run("sh", ["-c", `ls -1 '${dir}'`], { timeout: 5000 })).stdout
        .split("\n")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "")
    : await fs.readdir(dir);
  const log =
    names.find((name) => name.startsWith("isolate-") && name.endsWith(".log")) ??
    names.find((name) => name.endsWith("v8.log"));
  if (log === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "node --prof produced no V8 log",
      ["Check that the command actually starts a Node.js process."],
    );
  }
  const logPath = remote ? path.posix.join(dir, log) : path.join(dir, log);
  const processed = await runner.run(executable, ["--prof-process", logPath], {
    timeout: options.timeout ?? 120000,
    rawArgs: true,
  });
  if (processed.exitCode !== 0) {
    const detail = processed.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `node --prof-process failed${detail === "" ? "" : `: ${detail}`}`,
      ["Check that the isolate log was written by a full run."],
    );
  }
  return { processedOutput: processed.stdout };
}
