/**
 * JDK toolchain resolution
 *
 * Locates version-matched jps / jmap / jstack / jstat / jcmd binaries from
 * the target JVM's java.home, explicit configuration or PATH. JDK tools use
 * the Attach API which is sensitive to version mismatches, so resolution
 * prefers the target's own JDK home.
 */

import { findExecutable } from "../capability.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runner.js";
import type { CommandResult, PerfTarget } from "../types.js";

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
}

/** Options for running a JDK tool */
export interface RunJdkToolOptions {
  timeout?: number;
  maxOutputBytes?: number;
  allowDestructive?: boolean;
  rawArgs?: boolean;
  jdkHome?: string;
  toolPaths?: Record<string, string>;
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
    return findExecutable(tool, { toolPaths: options.toolPaths });
  }
  const jdkHome = options.jdkHome ?? target?.jdkHome;
  return findExecutable(tool, jdkHome === undefined ? {} : { jdkHome });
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
  const runner = new LocalCommandRunner();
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

/** Parse `java -version` stderr into a version string */
export function parseJavaVersion(output: string): string | undefined {
  const match = /version "([^"]+)"/.exec(output);
  return match?.[1];
}
