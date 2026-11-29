/**
 * js-debug helpers
 *
 * The js-debug protocol talks directly to the Node.js inspector's CDP
 * endpoint, so no external debug adapter is required. This module resolves
 * the inspector port shared by the managed target process and the client.
 */

import type { DebugConfig } from "../../types/config.js";

/**
 * Resolve the inspector (CDP) port for a js-debug session.
 *
 * `config.port` is the inspector port itself, for both launch and attach:
 * launch starts the target with `--inspect=<host>:<resolvedPort>` and the
 * client connects to that same port. An explicit `cdpPort` overrides it.
 * @param config - Session configuration
 * @returns Explicit cdpPort when configured, otherwise config.port
 */
export function resolveCdpPort(config: DebugConfig): number {
  const explicit = (config as Record<string, unknown>)["cdpPort"];
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit > 0) {
    return explicit;
  }
  return config.port;
}
