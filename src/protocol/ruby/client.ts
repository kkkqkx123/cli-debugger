/**
 * Ruby Client Implementation
 *
 * Connects to a Ruby debug adapter over DAP.
 * The adapter is started externally; this client attaches via host and port.
 *
 * @experimental Minimal DAP wrapper: basic breakpoint/stepping/inspection
 * only, with no protocol-specific e2e coverage yet. See README for the
 * protocol support matrix.
 */

import type { DebugConfig } from "../../types/config.js";
import { BaseDAPClient, type DAPAdapterConfig } from "../dap/client.js";

/** Default Ruby adapter configuration */
const DEFAULT_LAUNCH_CONFIG: Record<string, unknown> = {
  type: "ruby",
  request: "attach",
};

/**
 * Ruby debug client using DAP
 */
export class RubyClient extends BaseDAPClient {
  constructor(config: DebugConfig) {
    const launchConfig = { ...DEFAULT_LAUNCH_CONFIG };
    const configExt = config as Record<string, unknown>;
    if (configExt["launchConfig"] && typeof configExt["launchConfig"] === "object") {
      Object.assign(launchConfig, configExt["launchConfig"]);
    }
    const adapterConfig: DAPAdapterConfig = {
      name: "ruby",
      languages: ["ruby"],
      runtimeName: "ruby",
      protocolVersion: "1.0.0",
      launchConfig,
    };
    super(config, adapterConfig);
  }
}
