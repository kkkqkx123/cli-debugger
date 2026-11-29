/**
 * Session backend abstraction
 *
 * Wraps a protocol client, its event source, capabilities and optional
 * managed target process. The daemon uses this layer instead of assuming
 * every protocol has the same launch/output/event semantics.
 */

import type { DebugProtocol } from "../protocol/base.js";
import type { DebugConfig } from "../types/config.js";
import type { DebugEvent } from "../types/debug.js";

/** Capabilities exposed by a hosted session */
export interface SessionCapabilities {
  output: boolean;
  launch: boolean;
  hitCount: boolean;
  drainEvents: boolean;
  eventMode: "push" | "poll";
}

/** Event consumption surface used by the daemon poll loop */
export interface EventSource {
  isConnected(): boolean;
  waitForEvent(timeout?: number): Promise<DebugEvent | null>;
  drainEvents?(): DebugEvent[];
}

/** A single captured target process output line */
export interface TargetOutputLine {
  text: string;
  stream: "stdout" | "stderr";
}

/** Managed target lifecycle (external process or no-op) */
export interface TargetController {
  readonly managed: boolean;
  stop(): Promise<void>;
  /** Drain captured target process output lines since the previous call */
  drainOutput?(): TargetOutputLine[];
}

/** Complete daemon-side view of one session */
export interface SessionBackend {
  readonly id: string;
  readonly config: DebugConfig;
  readonly client: DebugProtocol;
  readonly capabilities: SessionCapabilities;
  readonly eventSource: EventSource;
  readonly target: TargetController;
  close(): Promise<void>;
}

/**
 * Protocols whose clients surface target output events (console/log
 * streams). Named by capability rather than protocol family: js-debug is a
 * CDP client, not DAP, but it reports output just the same.
 */
export const OUTPUT_PROTOCOLS = new Set(["py-debug", "debugpy", "js-debug", "dap"]);
const EXTERNAL_LAUNCH_PROTOCOLS = new Set([
  "jdwp",
  "dlv",
  "py-debug",
  "debugpy",
  "js-debug",
  "dap",
]);
const HIT_COUNT_PROTOCOLS = new Set([
  "jdwp",
  "dlv",
  "lldb",
  "py-debug",
  "debugpy",
  "js-debug",
  "dap",
]);

/** No-op target used for attach-only sessions and LLDB-managed targets */
export const NOOP_TARGET: TargetController = {
  managed: false,
  async stop(): Promise<void> {
    // Nothing to stop
  },
};

/**
 * Compute capabilities for a protocol/client pair.
 * @param config - Session configuration
 * @param client - Connected protocol client
 */
export function capabilitiesFor(
  config: DebugConfig,
  client: DebugProtocol,
): SessionCapabilities {
  const protocol = config.protocol;
  const reported = client.protocolName();
  const matches = (set: Set<string>): boolean =>
    set.has(protocol) || set.has(reported);
  const drain = (client as { drainEvents?: () => DebugEvent[] }).drainEvents;
  const hasDrain = typeof drain === "function";
  return {
    output: matches(OUTPUT_PROTOCOLS),
    launch: matches(EXTERNAL_LAUNCH_PROTOCOLS) || protocol === "lldb" || reported === "lldb",
    hitCount: matches(HIT_COUNT_PROTOCOLS),
    drainEvents: hasDrain,
    eventMode: hasDrain ? "push" : "poll",
  };
}

/**
 * Create a session backend.
 * @param id - Daemon session ID
 * @param config - Session configuration
 * @param client - Connected protocol client
 * @param target - Managed target controller (defaults to no-op)
 */
export function createSessionBackend(
  id: string,
  config: DebugConfig,
  client: DebugProtocol,
  target: TargetController = NOOP_TARGET,
): SessionBackend {
  const capabilities: SessionCapabilities = capabilitiesFor(config, client);
  if (typeof target.drainOutput === "function") {
    capabilities.output = true;
  }
  return {
    id,
    config,
    client,
    capabilities,
    eventSource: client,
    target,
    async close(): Promise<void> {
      try {
        await client.close();
      } finally {
        await target.stop();
      }
    },
  };
}