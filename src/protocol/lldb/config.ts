/**
 * LLDB configuration validation and normalization, extracted from
 * `LLDBClient` so the client keeps only protocol orchestration.
 */

import type { DebugConfig } from "../../types/config.js";
import { APIError, ErrorType, ErrorCodes } from "../errors.js";
import type { LLDBConfig } from "./types.js";

export function validateLLDBConfig(
  config: DebugConfig,
  extra: Record<string, unknown>,
): LLDBConfig {
  if (config.protocol !== "lldb") {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      `Expected protocol 'lldb', got '${config.protocol}'`,
      { protocol: config.protocol },
    );
  }

  const target = extra["target"] as string | undefined;
  if (!target) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      "LLDB requires 'target' configuration",
      { protocol: config.protocol },
    );
  }

  // Build LLDBConfig with defaults
  return {
    protocol: "lldb",
    target: target,
    coreFile: extra["coreFile"] as string | undefined,
    pythonPath: extra["pythonPath"] as string | undefined,
    attachPid: extra["attachPid"] as number | undefined,
    waitFor: (extra["waitFor"] as boolean) ?? false,
    timeout: config.timeout,
    launchArgs: extra["launchArgs"] as string[] | undefined,
    env: extra["env"] as Record<string, string> | undefined,
    workingDir: extra["workingDir"] as string | undefined,
    stopAtEntry: (extra["stopAtEntry"] as boolean) ?? false,
  };
}
