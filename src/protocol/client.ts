/**
 * Client factory and protocol registry
 */

import type { DebugProtocol, ProtocolFactory, ProtocolMetadata, ProtocolMaturity } from "./base.js";
import type { DebugConfig } from "../types/config.js";
import { DebugConfigSchema } from "../types/config.js";
import { APIError, ErrorType, ErrorCodes } from "./errors.js";

/** Protocol registry */
const registry = new Map<string, ProtocolFactory>();

/** Release maturity per registered protocol (defaults to "stable") */
const registryMetadata = new Map<string, ProtocolMetadata>();

/**
 * Lazy factories: protocol name -> async loader resolving the real factory.
 * Names registered here appear in the registry listing immediately (daemon
 * `hello` responses depend on the complete name list), while the heavy
 * implementation module is only imported on first client creation.
 */
const lazyRegistry = new Map<string, () => Promise<ProtocolFactory>>();

/** Release maturity per lazily registered protocol */
const lazyRegistryMetadata = new Map<string, ProtocolMetadata>();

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
 * @param metadata - Optional registration metadata (release maturity)
 * @throws APIError if protocol is already registered
 */
export function registerProtocol(
  name: string,
  factory: ProtocolFactory,
  metadata?: ProtocolMetadata,
): void {
  if (!factory) {
    throw new APIError(
      ErrorType.InputError,
      ErrorCodes.InvalidInput,
      "Protocol factory cannot be null",
    );
  }
  assertRegistrable(name);
  registry.set(name, factory);
  if (metadata !== undefined) {
    registryMetadata.set(name, metadata);
  }
}

/**
 * Register a protocol plugin whose implementation loads on first use.
 * The name is listed immediately; the loader is replaced by the concrete
 * factory after the first resolution.
 * @param name - Protocol name
 * @param loader - Async loader resolving the protocol factory
 * @param metadata - Optional registration metadata (release maturity)
 * @throws APIError if protocol is already registered
 */
export function registerProtocolLazy(
  name: string,
  loader: () => Promise<ProtocolFactory>,
  metadata?: ProtocolMetadata,
): void {
  assertRegistrable(name);
  lazyRegistry.set(name, loader);
  if (metadata !== undefined) {
    lazyRegistryMetadata.set(name, metadata);
  }
}

/**
 * Unregister a protocol plugin
 * @param name - Protocol name
 * @returns true if protocol was unregistered, false if it didn't exist
 */
export function unregisterProtocol(name: string): boolean {
  const removed = registry.delete(name) || lazyRegistry.delete(name);
  registryMetadata.delete(name);
  lazyRegistryMetadata.delete(name);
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
 * Get the list of registered protocols with their release maturity.
 * Protocols registered without metadata default to "stable".
 */
export function getRegisteredProtocolsWithMaturity(): Array<{
  name: string;
  maturity: ProtocolMaturity;
}> {
  return Array.from(registry.keys())
    .concat(Array.from(lazyRegistry.keys()))
    .map((name) => ({ name, maturity: getProtocolMetadata(name).maturity ?? "stable" }));
}

/**
 * Get the registration metadata for a protocol. Returns an empty object
 * (implying "stable") when the protocol is unknown or has no metadata.
 */
export function getProtocolMetadata(name: string): ProtocolMetadata {
  return registryMetadata.get(name) ?? lazyRegistryMetadata.get(name) ?? {};
}

/**
 * Check whether a protocol is registered as experimental. Experimental
 * protocols may change behavior without a major release.
 */
export function isExperimentalProtocol(name: string): boolean {
  return getProtocolMetadata(name).maturity === "experimental";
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
  registryMetadata.clear();
  lazyRegistryMetadata.clear();
}
