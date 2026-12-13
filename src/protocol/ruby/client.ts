/**
 * Ruby Client Implementation
 *
 * Connects to the Ruby debug adapter over DAP (rdbg / debug.gem). The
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

/** Validated Ruby adapter launch config (rdbg DAP shape) */
export const RubyLaunchConfigSchema = z
  .object({
    /** DAP adapter type; rdbg uses "ruby" */
    type: z.enum(["ruby"]).default("ruby"),
    /** Whether the adapter launches the program or attaches to it */
    request: z.enum(["launch", "attach"]).default("attach"),
    /** Report file names as long (absolute) paths in stack traces */
    useLongFilenames: z.boolean().optional(),
    /** Pause the target on the first line */
    stopOnEntry: z.boolean().optional(),
  })
  .passthrough();

/** Validated Ruby launch config type (inferred from the Zod schema) */
export type RubyLaunchConfig = z.infer<typeof RubyLaunchConfigSchema>;

/** Parse and validate a Ruby launch config, applying schema defaults */
export function parseRubyLaunchConfig(raw: unknown): RubyLaunchConfig {
  const parsed = RubyLaunchConfigSchema.safeParse(
    typeof raw === "object" && raw !== null ? raw : {},
  );
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "launchConfig"}: ${issue.message}`)
      .join("; ");
    throw inputError(ErrorCodes.InvalidInput, `Invalid ruby launchConfig: ${issues}`);
  }
  return parsed.data;
}

/**
 * Ruby debug client using DAP
 */
export class RubyClient extends BaseDAPClient {
  /** Validated launch config with schema defaults applied */
  readonly launchConfig: RubyLaunchConfig;

  constructor(config: DebugConfig) {
    const launchConfig = parseRubyLaunchConfig(
      (config as Record<string, unknown>)["launchConfig"],
    );
    const adapterConfig: DAPAdapterConfig = {
      name: "ruby",
      languages: ["ruby"],
      runtimeName: "ruby",
      protocolVersion: "1.0.0",
      launchConfig,
    };
    super(config, adapterConfig);
    this.launchConfig = launchConfig;
  }

  /**
   * Ruby-specific: probe the runtime version of the paused target by
   * evaluating `RUBY_VERSION` (e.g. "3.2.2"). Best-effort: returns
   * "unknown" when not connected, the target is running, or the adapter
   * refuses the evaluation.
   */
  async getRubyVersion(): Promise<string> {
    try {
      const response = await this.sendDAPRequest("evaluate", {
        expression: "RUBY_VERSION",
        context: "repl",
      });
      const body = response.body as { result?: string } | undefined;
      return body?.result?.replace(/^["']|["']$/g, "").trim() || "unknown";
    } catch {
      return "unknown";
    }
  }

  /**
   * Protocol metadata enriched with the real Ruby runtime version when
   * the target is reachable; falls back to the base metadata otherwise
   * (e.g. before connect(), where evaluation is unavailable).
   */
  override async version(): Promise<VersionInfo> {
    const base = await super.version();
    const runtimeVersion = await this.getRubyVersion();
    return runtimeVersion === "unknown" ? base : { ...base, runtimeVersion };
  }
}
