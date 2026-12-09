/**
 * Executable resolution for the effective execution host
 *
 * Every tool invocation ultimately spawns an executable name. When a
 * remote runner (SSH / daemon) is selected the executable must be resolved
 * on the target host, not on this machine: a local absolute path would be
 * meaningless remotely and a local miss would wrongly report ToolNotFound.
 */

import { findExecutable } from "../capability.js";
import { SshCommandRunner } from "./ssh-runner.js";
import { DaemonCommandRunner } from "./daemon-runner.js";
import type { ExternalCommandRunner } from "./runner.js";

/** Options for resolving a tool for the effective execution host */
export interface ResolveExecutableOptions {
  toolPaths?: Record<string, string>;
  jdkHome?: string;
  extraDirs?: string[];
  runner?: ExternalCommandRunner;
}

function isRemoteRunner(runner: ExternalCommandRunner): boolean {
  return runner instanceof SshCommandRunner || runner instanceof DaemonCommandRunner;
}

/**
 * Resolve an executable name.
 *
 * - local execution: delegate to `findExecutable` (absolute path or undefined)
 * - remote execution: honor an explicit toolPaths override, otherwise return
 *   the bare name so the target host's PATH resolves it
 */
export function resolveExecutable(
  name: string,
  options: ResolveExecutableOptions = {},
): string | undefined {
  const runner = options.runner;
  if (runner === undefined || !isRemoteRunner(runner)) {
    return findExecutable(name, {
      ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
      ...(options.jdkHome === undefined ? {} : { jdkHome: options.jdkHome }),
      ...(options.extraDirs === undefined ? {} : { extraDirs: options.extraDirs }),
    });
  }
  const override = options.toolPaths?.[name];
  if (override !== undefined && override.trim() !== "") {
    return override;
  }
  return name;
}
