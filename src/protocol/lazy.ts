/**
 * Lazy built-in protocol registration
 *
 * Registers the built-in protocol implementations as lazy factories so that
 * CLI startup does not import every protocol implementation eagerly. Names
 * appear in the registry immediately; each implementation module is imported
 * on first client creation.
 *
 * The SDK entry point (`src/index.ts`) and the `cli-debugger/protocol`
 * subpath export keep their eager static registration; only the CLI switches
 * to this module.
 */

import { registerProtocolLazy } from "./client.js";
import type { DebugConfig } from "../types/config.js";
import type { DebugProtocol } from "./base.js";

const BUILTIN_PROTOCOLS: Record<string, () => Promise<new (config: DebugConfig) => DebugProtocol>> = {
  jdwp: () => import("./jdwp/client.js").then((m) => m.JDWPClient),
  dlv: () => import("./dlv/client.js").then((m) => m.DlvClient),
  lldb: () => import("./lldb/client.js").then((m) => m.LLDBClient),
  debugpy: () => import("./py-debug/client.js").then((m) => m.DebugPyClient),
  "py-debug": () => import("./py-debug/client.js").then((m) => m.DebugPyClient),
  dotnet: () => import("./dotnet/client.js").then((m) => m.DotnetClient),
  ruby: () => import("./ruby/client.js").then((m) => m.RubyClient),
  php: () => import("./php/client.js").then((m) => m.PhpClient),
  "js-debug": () => import("./js-debug/client.js").then((m) => m.JsDebugClient),
};

/**
 * Register all built-in protocols as lazy factories.
 * Call once during CLI program assembly, before commands can create clients.
 */
export function registerBuiltinProtocolsLazily(): void {
  for (const [name, load] of Object.entries(BUILTIN_PROTOCOLS)) {
    registerProtocolLazy(name, async () => {
      const ClientClass = await load();
      return (config: DebugConfig) => new ClientClass(config);
    });
  }
}
