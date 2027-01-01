/**
 * DebugPy Client Implementation
 *
 * DebugPy is the Python debug adapter for DAP (Debug Adapter Protocol).
 * This implementation connects to a debugpy TCP adapter and communicates
 * using the DAP (Debug Adapter Protocol) wire format.
 *
 * Usage:
 *   const client = new DebugPyClient({ protocol: "py-debug", host: "127.0.0.1", port: 5678 });
 *   await client.connect();
 */

import type { DebugConfig } from "../../types/config.js";
import type { VersionInfo } from "../../types/metadata.js";
import { BaseDAPClient, type DAPAdapterConfig } from "../dap/client.js";

/** Default py-debug adapter configuration */
const DEFAULT_LAUNCH_CONFIG: Record<string, unknown> = {
  type: "python",
  request: "attach",
  pathMappings: [],
  justMyCode: true,
  showReturnValue: false,
  logToFile: false,
  debugOptions: ["RedirectOutput"],
};

/**
 * DebugPy Client implementation using DAP
 */
export class DebugPyClient extends BaseDAPClient {
  constructor(config: DebugConfig) {
    const launchConfig = { ...DEFAULT_LAUNCH_CONFIG };
    const configExt = config as Record<string, unknown>;
    if (configExt["launchConfig"] && typeof configExt["launchConfig"] === "object") {
      Object.assign(launchConfig, configExt["launchConfig"]);
    }
    const adapterConfig: DAPAdapterConfig = {
      name: "py-debug",
      languages: ["python"],
      runtimeName: "python",
      protocolVersion: "1.0.0",
      launchConfig,
    };
    super(config, adapterConfig);
  }

  /**
   * Python-specific: Evaluate expression using the debugger's internals
   * (e.g., sys module, os module, or debugger utilities)
   */
  async pythonEval(expression: string, context: "repl" | "hover" | "watch" = "repl"): Promise<{ result: string; type: string }> {
    const response = await this.sendDAPRequest("evaluate", {
      expression,
      context,
    });
    const body = response.body as { result?: string; type?: string } | undefined;
    return {
      result: body?.result ?? "",
      type: body?.type ?? "unknown",
    };
  }

  /**
   * Python-specific: Get Python runtime version.
   * Evaluates `__import__('sys').version` so the call does not depend on
   * `sys` being already imported in the target frame. Best-effort: returns
   * "unknown" when not connected or the adapter refuses the evaluation.
   */
  async getPythonVersion(): Promise<string> {
    try {
      const response = await this.sendDAPRequest("evaluate", {
        expression: "__import__('sys').version",
        context: "repl",
      });
      const body = response.body as { result?: string } | undefined;
      return body?.result?.trim() || "unknown";
    } catch {
      return "unknown";
    }
  }

  /**
   * Protocol metadata enriched with the real Python runtime version when
   * the target is reachable; falls back to the base metadata otherwise
   * (e.g. before connect(), where evaluation is unavailable).
   */
  override async version(): Promise<VersionInfo> {
    const base = await super.version();
    const runtimeVersion = await this.getPythonVersion();
    return runtimeVersion === "unknown" ? base : { ...base, runtimeVersion };
  }

  /**
   * debugpy parses `hitCondition` with int(), so the VS Code `=N` form fails.
   * Send a plain integer hit count instead.
   */
  override formatHitCondition(hitCount: number): string {
    return String(Math.floor(hitCount));
  }
}