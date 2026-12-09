/**
 * JDK toolchain resolution
 *
 * Locates version-matched jps / jmap / jstack / jstat / jcmd binaries from
 * the target JVM's java.home, explicit configuration or PATH. JDK tools use
 * the Attach API which is sensitive to version mismatches, so resolution
 * prefers the target's own JDK home.
 */

import { resolveExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { CommandResult, PerfTarget } from "../types/index.js";

/** JDK tools managed by this module */
export const JDK_TOOLS = [
  "jps",
  "jmap",
  "jstack",
  "jstat",
  "jcmd",
  "jinfo",
] as const;

/** A JDK tool name */
export type JdkToolName = (typeof JDK_TOOLS)[number];

/** Options for JDK tool resolution */
export interface ResolveJdkToolOptions {
  /** Explicit JDK home override (config jdkHome) */
  jdkHome?: string;
  /** Explicit per-tool path overrides (config toolPaths) */
  toolPaths?: Record<string, string>;
  /** Command runner for daemon / SSH execution */
  runner?: ExternalCommandRunner;
}

/** Options for running a JDK tool */
export interface RunJdkToolOptions {
  timeout?: number;
  maxOutputBytes?: number;
  allowDestructive?: boolean;
  rawArgs?: boolean;
  jdkHome?: string;
  toolPaths?: Record<string, string>;
  runner?: ExternalCommandRunner;
}

/** Fail when the target is not a JVM */
export function ensureJvmTarget(target: PerfTarget): void {
  if (target.remote === true && target.pid === 0) {
    throw new PerfError(
      PerfErrorCode.TargetNotJvm,
      "Remote JVM targets require a JMX or JFR streaming endpoint",
      [
        "Pass --jmx for a remote JVM or run the analysis through the daemon.",
        "Go pprof and Node CDP endpoints support remote targets directly.",
      ],
    );
  }
  if (target.runtime !== "jvm") {
    throw new PerfError(
      PerfErrorCode.TargetNotJvm,
      `Target ${target.pid} is not a JVM (runtime: ${target.runtime})`,
      [
        "Heap, thread and GC analysis requires a JVM target.",
        "Use the matching profiler for the target runtime.",
      ],
    );
  }
}

/** Resolve the executable for a JDK tool, preferring the target JDK home */
export function resolveJdkTool(
  tool: string,
  target?: PerfTarget,
  options: ResolveJdkToolOptions = {},
): string | undefined {
  if (options.toolPaths?.[tool] !== undefined) {
    return resolveExecutable(tool, {
      toolPaths: options.toolPaths,
      ...(options.runner === undefined ? {} : { runner: options.runner }),
    });
  }
  const jdkHome = options.jdkHome ?? target?.jdkHome;
  return resolveExecutable(tool, {
    ...(jdkHome === undefined ? {} : { jdkHome }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

/** Alias kept for call sites that distinguish explicit path resolution */
export const resolveJdkToolPath = resolveJdkTool;

/**
 * Run a JDK tool against a target PID.
 * Maps attach failures to PerfError with actionable suggestions.
 */
export async function runJdkTool(
  tool: JdkToolName | string,
  target: PerfTarget,
  args: string[],
  options: RunJdkToolOptions = {},
): Promise<CommandResult> {
  ensureJvmTarget(target);
  const executable = resolveJdkToolPath(tool, target, {
    ...(options.jdkHome === undefined ? {} : { jdkHome: options.jdkHome }),
    ...(options.toolPaths === undefined
      ? {}
      : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      `Executable '${tool}' was not found`,
      [
        `Install a JDK providing '${tool}' and make sure it is on PATH.`,
        "Set plugins.perf.toolPaths or plugins.perf.jdkHome explicitly.",
        "Use a JDK matching the target JVM version.",
      ],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  let result: CommandResult;
  try {
    result = await runner.run(executable, args, {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: options.maxOutputBytes }),
      ...(options.allowDestructive === undefined
        ? {}
        : { allowDestructive: options.allowDestructive }),
      ...(options.rawArgs === true ? { rawArgs: true } : {}),
    });
  } catch (error) {
    if (error instanceof PerfError) {
      throw error;
    }
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `Failed to run '${tool}': ${(error as Error).message}`,
      ["Verify the target process is still running and accessible."],
      { cause: error },
    );
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    const attachFailed =
      /attach|permission|access|connect|not.*jvm|no such process/i.test(
        `${result.stderr}\n${result.stdout}`,
      );
    throw new PerfError(
      attachFailed ? PerfErrorCode.AttachFailed : PerfErrorCode.CommandFailed,
      `'${tool}' failed for PID ${target.pid}${detail === "" ? "" : `: ${detail}`}`,
      attachFailed
        ? [
            "Verify the current user can attach to the target JVM.",
            "Use a JDK matching the target JVM version (check java.home).",
            "In containers, ensure /tmp and PID namespace access or use jattach.",
          ]
        : [
            "Verify the target process is still running and accessible.",
            "Check tool permissions and version compatibility.",
          ],
    );
  }
  return result;
}

/** Options for remote jstatd queries (no local Attach needed) */
export interface RunJstatRemoteOptions {
  timeout?: number;
  maxOutputBytes?: number;
  jdkHome?: string;
  toolPaths?: Record<string, string>;
  runner?: ExternalCommandRunner;
}

/**
 * Run `jstat -gc -t <vmid>@<host>[:<port>]` against a jstatd registry.
 * The query travels over RMI, so the target JVM may live on another host
 * or inside a container without shared /tmp or PID namespace access.
 */
export async function runJstatRemote(
  vmid: number,
  host: string,
  options: RunJstatRemoteOptions & { port?: number; args?: string[] } = {},
): Promise<CommandResult> {
  if (!Number.isInteger(vmid) || vmid < 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid remote VM id: ${String(vmid)}`,
      ["Use the numeric VM id reported by jps on the target host."],
    );
  }
  if (host.trim() === "") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "jstatd host cannot be empty",
      ["Pass the jstatd registry host explicitly."],
    );
  }
  const executable = resolveExecutable("jstat", {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.jdkHome === undefined ? {} : { jdkHome: options.jdkHome }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'jstat' was not found",
      ["Install a JDK and make sure jstat is on PATH.", "Set plugins.perf.toolPaths[\"jstat\"] explicitly."],
    );
  }
  const target = `${vmid}@${host}${options.port === undefined ? "" : `:${options.port}`}`;
  const runner = options.runner ?? new LocalCommandRunner();
  try {
    return await runner.run(executable, ["-gc", "-t", target, ...(options.args ?? [])], {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: options.maxOutputBytes }),
    });
  } catch (error) {
    if (error instanceof PerfError) {
      throw error;
    }
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `Failed to query jstatd at ${host}: ${(error as Error).message}`,
      ["Verify jstatd runs on the target host and the RMI port is reachable."],
      { cause: error },
    );
  }
}

/** Parse `java -version` stderr into a version string */
export function parseJavaVersion(output: string): string | undefined {
  const match = /version "([^"]+)"/.exec(output);
  return match?.[1];
}

/** Options for jattach invocations (container-friendly Attach) */
export interface RunJattachOptions {
  timeout?: number;
  maxOutputBytes?: number;
  toolPaths?: Record<string, string>;
  runner?: ExternalCommandRunner;
}

/**
 * Run `jattach <pid> <cmd> [args...]` for container/PID-namespace targets
 * where the JDK Attach listener is unreachable from this mount namespace.
 */
export async function runJattach(
  pid: number,
  command: string,
  args: string[] = [],
  options: RunJattachOptions = {},
): Promise<CommandResult> {
  const executable = resolveExecutable("jattach", {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'jattach' was not found",
      [
        "Build jattach (apangin/jattach) and make sure it is on PATH.",
        'Set plugins.perf.toolPaths["jattach"] explicitly.',
        "Without jattach, share /tmp and the PID namespace with the target container.",
      ],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, [String(pid), command, ...args], {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
  });
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.AttachFailed,
      `jattach failed for PID ${pid}: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      [
        "Verify SYS_PTRACE capability and shared /tmp with the target container.",
        "Check that the PID belongs to a JVM process.",
      ],
    );
  }
  return result;
}
