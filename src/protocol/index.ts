/**
 * Protocol module exports
 */

// Re-export types from centralized types module
export type {
  ThreadInfo,
  StackFrame,
  BreakpointInfo,
  Variable,
  DebugEvent,
} from "../types/debug.js";

export type { VersionInfo, Capabilities } from "../types/metadata.js";

export type { DebugConfig } from "../types/config.js";

// Protocol interface and factory
export type {
  DebugProtocol,
  ProtocolFactory,
  ProtocolMetadata,
  ProtocolMaturity,
} from "./base.js";

// Errors
export {
  ErrorType,
  ErrorCodes,
  APIError,
  connectionError,
  protocolError,
  commandError,
  inputError,
  internalError,
} from "./errors.js";

// Client factory and registry
export {
  registerProtocol,
  registerProtocolLazy,
  unregisterProtocol,
  createClient,
  createClientWithoutConnect,
  getRegisteredProtocols,
  getRegisteredProtocolsWithMaturity,
  getProtocolMetadata,
  isExperimentalProtocol,
  hasProtocol,
  getProtocolFactory,
  clearRegistry,
} from "./client.js";

// JDWP protocol implementation
export { JDWPClient } from "./jdwp/client.js";
export * as jdwp from "./jdwp/index.js";

// Delve protocol implementation
export { DlvClient } from "./dlv/client.js";
export * as dlv from "./dlv/index.js";

// LLDB protocol implementation
export { LLDBClient } from "./lldb/client.js";
export * as lldb from "./lldb/index.js";

// py-debug (Python) protocol implementation
export { DebugPyClient } from "./py-debug/client.js";
export * as pydebug from "./py-debug/index.js";

// dotnet protocol implementation
export { DotnetClient } from "./dotnet/client.js";
export * as dotnet from "./dotnet/index.js";

// ruby protocol implementation
export { RubyClient } from "./ruby/client.js";
export * as ruby from "./ruby/index.js";

// php protocol implementation
export { PhpClient } from "./php/client.js";
export * as php from "./php/index.js";

// js-debug (JavaScript/TypeScript) protocol implementation
export { JsDebugClient } from "./js-debug/client.js";
export * as jsdebug from "./js-debug/index.js";

// Auto-register protocols
import { registerProtocol } from "./client.js";
import { JDWPClient } from "./jdwp/client.js";
import { DlvClient } from "./dlv/client.js";
import { LLDBClient } from "./lldb/client.js";
import { DebugPyClient } from "./py-debug/client.js";
import { DotnetClient } from "./dotnet/client.js";
import { RubyClient } from "./ruby/client.js";
import { PhpClient } from "./php/client.js";
import { JsDebugClient } from "./js-debug/client.js";

registerProtocol("jdwp", (config) => new JDWPClient(config));
registerProtocol("dlv", (config) => new DlvClient(config));
registerProtocol("lldb", (config) => new LLDBClient(config));
registerProtocol("debugpy", (config) => new DebugPyClient(config));
registerProtocol("py-debug", (config) => new DebugPyClient(config));
// The three DAP-wrapper protocols below are experimental: minimal adapter
// integration with a narrower tested surface than the stable protocols.
registerProtocol("dotnet", (config) => new DotnetClient(config), { maturity: "experimental" });
registerProtocol("ruby", (config) => new RubyClient(config), { maturity: "experimental" });
registerProtocol("php", (config) => new PhpClient(config), { maturity: "experimental" });
registerProtocol("js-debug", (config) => new JsDebugClient(config));
