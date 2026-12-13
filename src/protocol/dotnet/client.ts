/**
 * Dotnet Client Implementation
 *
 * Connects to a dotnet debug adapter over DAP (netcoredbg or the VS Code
 * coreclr adapter). The adapter is started externally or hosted via the
 * `adapterHosting` extension; this client attaches/launches through DAP.
 *
 * The launch config is validated with a Zod schema so invalid adapter
 * options surface as a structured InputError before any connection attempt.
 */

import { z } from "zod";
import type { DebugConfig } from "../../types/config.js";
import type { VersionInfo } from "../../types/metadata.js";
import { BaseDAPClient, type DAPAdapterConfig } from "../dap/client.js";
import { inputError, ErrorCodes } from "../errors.js";

/** Validated dotnet adapter launch config (coreclr DAP shape) */
export const DotnetLaunchConfigSchema = z
  .object({
    /** DAP adapter type; netcoredbg and the VS Code C# adapter use "coreclr" */
    type: z.enum(["coreclr", "clr"]).default("coreclr"),
    /** Whether the adapter launches the program or attaches to it */
    request: z.enum(["launch", "attach"]).default("attach"),
    /** Restrict stepping/evaluation to user code (adapter-level default) */
    justMyCode: z.boolean().default(true),
    /** Pause the target on the first line */
    stopOnEntry: z.boolean().optional(),
    /** Program path for request: "launch" (absolute or workspace-relative) */
    program: z.string().optional(),
  })
  .passthrough();

/** Validated dotnet launch config type (inferred from the Zod schema) */
export type DotnetLaunchConfig = z.infer<typeof DotnetLaunchConfigSchema>;

/** Parse and validate a dotnet launch config, applying schema defaults */
export function parseDotnetLaunchConfig(raw: unknown): DotnetLaunchConfig {
  const parsed = DotnetLaunchConfigSchema.safeParse(
    typeof raw === "object" && raw !== null ? raw : {},
  );
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "launchConfig"}: ${issue.message}`)
      .join("; ");
    throw inputError(ErrorCodes.InvalidInput, `Invalid dotnet launchConfig: ${issues}`);
  }
  return parsed.data;
}

/**
 * Dotnet debug client using DAP
 */
export class DotnetClient extends BaseDAPClient {
  /** Validated launch config with schema defaults applied */
  readonly launchConfig: DotnetLaunchConfig;

  constructor(config: DebugConfig) {
    const launchConfig = parseDotnetLaunchConfig(
      (config as Record<string, unknown>)["launchConfig"],
    );
    const adapterConfig: DAPAdapterConfig = {
      name: "dotnet",
      languages: ["csharp", "dotnet"],
      runtimeName: "dotnet",
      protocolVersion: "1.0.0",
      launchConfig,
    };
    super(config, adapterConfig);
    this.launchConfig = launchConfig;
  }

  /**
   * .NET-specific: probe the runtime version of the paused target by
   * evaluating `Environment.Version.ToString()` (e.g. "8.0.11").
   * Best-effort: returns "unknown" when not connected, the target is
   * running, or the adapter refuses the evaluation.
   */
  async getDotnetVersion(): Promise<string> {
    try {
      const response = await this.sendDAPRequest("evaluate", {
        expression: "Environment.Version.ToString()",
        context: "repl",
      });
      const body = response.body as { result?: string } | undefined;
      return body?.result?.replace(/^["']|["']$/g, "").trim() || "unknown";
    } catch {
      return "unknown";
    }
  }

  /**
   * Protocol metadata enriched with the real .NET runtime version when
   * the target is reachable; falls back to the base metadata otherwise
   * (e.g. before connect(), where evaluation is unavailable).
   */
  override async version(): Promise<VersionInfo> {
    const base = await super.version();
    const runtimeVersion = await this.getDotnetVersion();
    return runtimeVersion === "unknown" ? base : { ...base, runtimeVersion };
  }
}
