/**
 * js-debug helpers
 *
 * The js-debug protocol talks directly to the Node.js inspector's CDP
 * endpoint, so no external debug adapter is required. This module only
 * resolves the CDP port used by the managed target process.
 */

import type { DebugConfig } from "../../types/config.js";

/**
 * Resolve the CDP port used by the managed Node.js target process.
 * The js-debug client attaches to this port via the node inspector.
 * @param config - Session configuration
 * @returns Explicit cdpPort when configured, otherwise port + 1000
 */
export function resolveCdpPort(config: DebugConfig): number {
  const explicit = (config as Record<string, unknown>)["cdpPort"];
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit > 0) {
    return explicit;
  }
  return config.port + 1000;
}
