/**
 * Generic command-backed perf tool
 *
 * Phase 0 / 0.5 tools only need discovery plus raw command execution.
 * Structured parsers are added in later phases.
 */

import process from "node:process";
import { findExecutable, isPlatformSupported } from "../capability.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import type {
  PerfTool,
  ToolAvailability,
  ToolCheckOptions,
  ToolRequest,
} from "../interface.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { CommandResult, PerfOverhead } from "../types/index.js";

/** Definition for a command-backed tool */
export interface CommandToolDefinition {
  name: string;
  /** Executable name (defaults to name) */
  executable?: string;
  /** Supported platforms (defaults to any) */
  platforms?: string[];
  /** Production overhead level (defaults to medium) */
  overhead?: PerfOverhead;
  /** Arguments prepended to every invocation */
  defaultArgs?: string[];
  /** Extra suggestions when the tool is missing */
  suggestions?: string[];
}

function unavailable(
  reason: string,
  suggestions: string[],
): ToolAvailability {
  return { available: false, reason, suggestions };
}

/** Create a perf tool that discovers and executes a single executable */
export function createCommandTool(definition: CommandToolDefinition): PerfTool {
  const executable = definition.executable ?? definition.name;
  const platforms = definition.platforms ?? ["any"];
  const overhead = definition.overhead ?? "medium";
  const defaultArgs = definition.defaultArgs ?? [];

  return {
    name: definition.name,
    platforms,
    overhead,

    async check(options: ToolCheckOptions = {}): Promise<ToolAvailability> {
      if (!isPlatformSupported(platforms)) {
        return unavailable(
          `${definition.name} is not supported on ${process.platform}`,
          [
            `Run the analysis on a supported platform (${platforms.join(", ")}).`,
            "Use a remote target or daemon on a supported host.",
          ],
        );
      }

      const resolved = findExecutable(executable, {
        ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
        ...(options.jdkHome === undefined ? {} : { jdkHome: options.jdkHome }),
      });

      if (resolved === undefined) {
        return unavailable(
          `Executable '${executable}' was not found`,
          [
            `Install '${definition.name}' and make sure it is on PATH.`,
            `Set plugins.perf.toolPaths["${definition.name}"] to the executable path.`,
            ...(definition.suggestions ?? []),
          ],
        );
      }

      return { available: true, path: resolved, suggestions: [] };
    },

    async run(request: ToolRequest): Promise<CommandResult> {
      const availability = await this.check({
        ...(request.target?.jdkHome === undefined
          ? {}
          : { jdkHome: request.target.jdkHome }),
        ...(request.toolPaths === undefined
          ? {}
          : { toolPaths: request.toolPaths }),
      });
      if (!availability.available || availability.path === undefined) {
        throw new PerfError(
          PerfErrorCode.ToolNotFound,
          availability.reason ?? `Tool '${definition.name}' is unavailable`,
          availability.suggestions,
        );
      }

      const runner = new LocalCommandRunner();
      const result = await runner.run(availability.path, [...defaultArgs, ...request.args], {
        ...(request.timeout === undefined ? {} : { timeout: request.timeout }),
        ...(request.allowDestructive === undefined
          ? {}
          : { allowDestructive: request.allowDestructive }),
        ...(request.rawArgs === true ? { rawArgs: true } : {}),
        ...(request.maxOutputBytes === undefined
          ? {}
          : { maxOutputBytes: request.maxOutputBytes }),
      });

      if (result.exitCode !== 0) {
        const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
        throw new PerfError(
          PerfErrorCode.CommandFailed,
          `'${definition.name}' exited with code ${result.exitCode}${detail === "" ? "" : `: ${detail}`}`,
          [
            "Verify the target process is still running and accessible.",
            "Check tool permissions and version compatibility.",
          ],
        );
      }

      return result;
    },
  };
}