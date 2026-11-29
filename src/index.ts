/**
 * CLI Debugger - Main entry point
 *
 * A multi-language debugging CLI client with plugin-based architecture
 *
 * Public surface is intentionally explicit. Internal layers (protocol
 * implementations, daemon) are exposed through their own subpath entries
 * (`cli-debugger/protocol`, `cli-debugger/daemon`) instead of being
 * re-exported here.
 */

// Export all types
export * from "./types/index.js";

// Register built-in protocols as a side effect of importing the package.
import "./protocol/index.js";

// Export session manager
export { SessionManager } from "./session/manager.js";
export type { SessionInfo, AutoContext, OutputMode } from "./session/manager.js";

// Export CLI entry
export { runCli } from "./cli/index.js";

// Export SDK facade (Debugger, events, config, query, assert, format)
export * from "./sdk/index.js";

// Export perf domain (registers built-in perf tools as a side effect)
export * from "./perf/index.js";
