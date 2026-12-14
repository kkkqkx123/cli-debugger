/**
 * Client factory and protocol registry
 */

import type { DebugProtocol, ProtocolFactory } from "./base.js";
import type { DebugConfig } from "../types/config.js";
import { DebugConfigSchema } from "../types/config.js";
import { APIError, ErrorType, ErrorCodes } from "./errors.js";

/** Protocol registry */
const registry = new Map<string, ProtocolFactory>();

/**
 * Lazy factories: protocol name -> async loader resolving the real factory.
 * Names registered here appear in the registry listing immediately (daemon
 * `hello` responses depend on the complete name list), while the heavy
 * implementation module is only imported on first client creation.
 */
const lazyRegistry = new Map<string, () => Promise<ProtocolFactory>>();

function assertRegistrable(name: string): void {
  if (!name || name.trim() === "") {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      "Protocol name cannot be empty",
    );
  }
  if (registry.has(name) || lazyRegistry.has(name)) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      `Protocol '${name}' is already registered`,
    );
  }
}

/**
 * Register a protocol plugin
 * @param name - Protocol name
 * @param factory - Protocol factory function
 * @throws APIError if protocol is already registered
 */
export function registerProtocol(name: string, factory: ProtocolFactory): void {
  if (!factory) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      "Protocol factory cannot be null",
    );
  }
  assertRegistrable(name);
  registry.set(name, factory);
}

/**
 * Register a protocol plugin whose implementation loads on first use.
 * The name is listed immediately; the loader is replaced by the concrete
 * factory after the first resolution.
 * @param name - Protocol name
 * @param loader - Async loader resolving the protocol factory
 * @throws APIError if protocol is already registered
 */
export function registerProtocolLazy(
  name: string,
  loader: () => Promise<ProtocolFactory>,
): void {
  assertRegistrable(name);
  lazyRegistry.set(name, loader);
}

/**
 * Unregister a protocol plugin
 * @param name - Protocol name
 * @returns true if protocol was unregistered, false if it didn't exist
 */
export function unregisterProtocol(name: string): boolean {
  const removed = registry.delete(name) || lazyRegistry.delete(name);
  return removed;
}

/**
 * Create a debugging client
 * @param config - Debug configuration
 * @returns Connected debug protocol client
 * @throws APIError if protocol is not registered or connection fails
 */
export async function createClient(
  config: DebugConfig,
): Promise<DebugProtocol> {
  // Validate configuration
  const validatedConfig = DebugConfigSchema.parse(config);

  const factory = await resolveFactory(validatedConfig.protocol, true);

  const client = factory(validatedConfig);
  await client.connect();
  return client;
}

/**
 * Create a client without connecting
 * @param config - Debug configuration
 * @returns Unconnected debug protocol client
 * @throws APIError if protocol is not registered
 */
export function createClientWithoutConnect(config: DebugConfig): DebugProtocol {
  // Validate configuration
  const validatedConfig = DebugConfigSchema.parse(config);

  const factory = registry.get(validatedConfig.protocol);

  if (!factory) {
    if (lazyRegistry.has(validatedConfig.protocol)) {
      throw new APIError(
        ErrorType.InputError,
        ErrorCodes.UnsupportedCommand,
        `Protocol '${validatedConfig.protocol}' is lazily registered. Use createClient, which loads its implementation on demand.`,
      );
    }
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.UnsupportedCommand,
      `Protocol '${validatedConfig.protocol}' is not registered. Available protocols: ${getRegisteredProtocols().join(", ")}`,
    );
  }

  return factory(validatedConfig);
}

/** Resolve a factory by name, resolving lazy loaders on demand. */
async function resolveFactory(
  protocol: string,
  allowLazy: boolean,
): Promise<ProtocolFactory> {
  const factory = registry.get(protocol);
  if (factory) return factory;

  const loader = allowLazy ? lazyRegistry.get(protocol) : undefined;
  if (loader === undefined) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.UnsupportedCommand,
      `Protocol '${protocol}' is not registered. Available protocols: ${getRegisteredProtocols().join(", ")}`,
    );
  }
  const resolved = await loader();
  lazyRegistry.delete(protocol);
  registry.set(protocol, resolved);
  return resolved;
}

/**
 * Get the list of registered protocols
 * @returns Array of protocol names
 */
export function getRegisteredProtocols(): string[] {
  return Array.from(registry.keys()).concat(Array.from(lazyRegistry.keys()));
}

/**
 * Check if a protocol is registered
 * @param name - Protocol name
 * @returns true if protocol is registered
 */
export function hasProtocol(name: string): boolean {
  return registry.has(name) || lazyRegistry.has(name);
}

/**
 * Get protocol factory
 * @param name - Protocol name
 * @returns Protocol factory or undefined
 */
export function getProtocolFactory(name: string): ProtocolFactory | undefined {
  return registry.get(name);
}

/**
 * Clear all registered protocols
 * Mainly useful for testing
 */
export function clearRegistry(): void {
  registry.clear();
  lazyRegistry.clear();
}
