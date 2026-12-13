/**
 * Php Client Implementation
 *
 * Connects to a PHP debug adapter over DAP (xdebug/php-debug). The
 * adapter is started externally or hosted via the `adapterHosting`
 * extension; this client attaches/launches through DAP.
 *
 * The launch config is validated with a Zod schema so invalid adapter
 * options surface as a structured InputError before any connection attempt.
 */

import { z } from "zod";
import type { DebugConfig } from "../../types/config.js";
import type { VersionInfo } from "../../types/metadata.js";
import { BaseDAPClient, type DAPAdapterConfig } from "../dap/client.js";
import { inputError, ErrorCodes } from "../errors.js";

/** Validated PHP adapter launch config (xdebug DAP shape) */
export const PhpLaunchConfigSchema = z
  .object({
    /** DAP adapter type; xdebug uses "php" */
    type: z.enum(["php"]).default("php"),
    /** Whether the adapter launches the program or attaches to it */
    request: z.enum(["launch", "attach"]).default("attach"),
    /** Enable adapter diagnostic logging */
    log: z.boolean().optional(),
    /** Pause the target on the first line */
    stopOnEntry: z.boolean().optional(),
  })
  .passthrough();

/** Validated PHP launch config type (inferred from the Zod schema) */
export type PhpLaunchConfig = z.infer<typeof PhpLaunchConfigSchema>;

/** Parse and validate a PHP launch config, applying schema defaults */
export function parsePhpLaunchConfig(raw: unknown): PhpLaunchConfig {
  const parsed = PhpLaunchConfigSchema.safeParse(
    typeof raw === "object" && raw !== null ? raw : {},
  );
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "launchConfig"}: ${issue.message}`)
      .join("; ");
    throw inputError(ErrorCodes.InvalidInput, `Invalid php launchConfig: ${issues}`);
  }
  return parsed.data;
}

/**
 * PHP debug client using DAP
 */
export class PhpClient extends BaseDAPClient {
  /** Validated launch config with schema defaults applied */
  readonly launchConfig: PhpLaunchConfig;

  constructor(config: DebugConfig) {
    const launchConfig = parsePhpLaunchConfig(
      (config as Record<string, unknown>)["launchConfig"],
    );
    const adapterConfig: DAPAdapterConfig = {
      name: "php",
      languages: ["php"],
      runtimeName: "php",
      protocolVersion: "1.0.0",
      launchConfig,
    };
    super(config, adapterConfig);
    this.launchConfig = launchConfig;
  }

  /**
   * PHP-specific: probe the runtime version of the paused target by
   * evaluating `phpversion()` (e.g. "8.3.1"). Best-effort: returns
   * "unknown" when not connected, the target is running, or the adapter
   * refuses the evaluation.
   */
  async getPhpVersion(): Promise<string> {
    try {
      const response = await this.sendDAPRequest("evaluate", {
        expression: "phpversion()",
        context: "repl",
      });
      const body = response.body as { result?: string } | undefined;
      return body?.result?.replace(/^["']|["']$/g, "").trim() || "unknown";
    } catch {
      return "unknown";
    }
  }

  /**
   * Protocol metadata enriched with the real PHP runtime version when
   * the target is reachable; falls back to the base metadata otherwise
   * (e.g. before connect(), where evaluation is unavailable).
   */
  override async version(): Promise<VersionInfo> {
    const base = await super.version();
    const runtimeVersion = await this.getPhpVersion();
    return runtimeVersion === "unknown" ? base : { ...base, runtimeVersion };
  }
}
