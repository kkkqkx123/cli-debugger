/**
 * Built-in runtime provider registration
 *
 * Importing this module registers the P1 language providers, mirroring
 * the tool registry side effect. Compose functions import the registry
 * directly so providers are available even when compose is used alone.
 */

import {
  registerRuntimeProvider,
  resolveRuntimeProvider,
} from "./provider.js";
import type { RuntimeProfilerProvider } from "./provider.js";
import { rustRuntimeProvider } from "./rust.js";
import { dotnetRuntimeProvider } from "./dotnet.js";
import { rubyRuntimeProvider } from "./ruby.js";
import { phpRuntimeProvider } from "./php.js";

export * from "./provider.js";
export { rustRuntimeProvider } from "./rust.js";
export { dotnetRuntimeProvider } from "./dotnet.js";
export { rubyRuntimeProvider } from "./ruby.js";
export { phpRuntimeProvider } from "./php.js";

const BUILTIN_PROVIDERS: RuntimeProfilerProvider[] = [
  rustRuntimeProvider,
  dotnetRuntimeProvider,
  rubyRuntimeProvider,
  phpRuntimeProvider,
];

/** Register built-in providers when absent (idempotent) */
export function registerBuiltinRuntimeProviders(): void {
  for (const provider of BUILTIN_PROVIDERS) {
    if (resolveRuntimeProvider(provider.runtime) === undefined) {
      registerRuntimeProvider(provider);
    }
  }
}

registerBuiltinRuntimeProviders();
