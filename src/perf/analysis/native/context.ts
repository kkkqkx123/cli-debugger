/**
 * Shared runtime context for NativeProfiler collaborators
 */

import type { PerfConfig } from "../../../types/config.js";
import type { ExternalCommandRunner } from "../../runners/runner.js";
import { PerfError, PerfErrorCode } from "../../errors.js";

/** Infrastructure shared by every NativeProfiler collaborator */
export interface NativeContext {
  config: Partial<PerfConfig>;
  runner: ExternalCommandRunner | undefined;
  timeoutFor(explicit?: number): number;
  requireConsent(tool: string): void;
  toolPaths(): Record<string, string> | undefined;
  runnerFor(
    explicit?: ExternalCommandRunner,
  ): ExternalCommandRunner | undefined;
}

export function createNativeContext(
  config: Partial<PerfConfig>,
  runner: ExternalCommandRunner | undefined,
): NativeContext {
  return {
    config,
    runner,
    timeoutFor(explicit?: number): number {
      return explicit ?? config.timeout ?? 120000;
    },
    requireConsent(tool: string): void {
      if (config.allowDestructive !== true) {
        throw new PerfError(
          PerfErrorCode.PermissionDenied,
          `${tool} has high overhead and requires explicit consent`,
          [
            "Re-run with --allow-destructive and --yes.",
            "Use low-overhead sampling (perf stat, language profilers) for production.",
          ],
        );
      }
    },
    toolPaths(): Record<string, string> | undefined {
      return config.toolPaths;
    },
    runnerFor(
      explicit?: ExternalCommandRunner,
    ): ExternalCommandRunner | undefined {
      return explicit ?? runner;
    },
  };
}
