/**
 * Dotnet Client Implementation
 *
 * Connects to a dotnet debug adapter over DAP.
 * The adapter is started externally; this client attaches via host and port.
 *
 * @experimental Minimal DAP wrapper: basic breakpoint/stepping/inspection
 * only, with no protocol-specific e2e coverage yet. See README for the
 * protocol support matrix.
 */

import type { DebugConfig } from "../../types/config.js";
import { BaseDAPClient, type DAPAdapterConfig } from "../dap/client.js";

/** Default dotnet adapter configuration */
const DEFAULT_LAUNCH_CONFIG: Record<string, unknown> = {
  type: "coreclr",
  request: "attach",
};

/**
 * Dotnet debug client using DAP
 */
export class DotnetClient extends BaseDAPClient {
  constructor(config: DebugConfig) {
    const launchConfig = { ...DEFAULT_LAUNCH_CONFIG };
    const configExt = config as Record<string, unknown>;
    if (configExt["launchConfig"] && typeof configExt["launchConfig"] === "object") {
      Object.assign(launchConfig, configExt["launchConfig"]);
    }
    const adapterConfig: DAPAdapterConfig = {
      name: "dotnet",
      languages: ["csharp", "dotnet"],
      runtimeName: "dotnet",
      protocolVersion: "1.0.0",
      launchConfig,
    };
    super(config, adapterConfig);
  }
}
