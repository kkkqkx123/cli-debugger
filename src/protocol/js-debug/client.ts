/**
 * js-debug (JavaScript/TypeScript) debug client
 *
 * Talks directly to the Node.js inspector's CDP (Chrome DevTools Protocol)
 * endpoint over WebSocket — no external debug adapter is required. The
 * daemon spawns the target with --inspect=<host>:<inspectorPort> and this
 * client attaches to that endpoint. Launch sessions are paused on attach
 * ("entry pause") so breakpoints can be configured before the program
 * reaches interesting code; attach sessions connect without pausing.
 *
 * Usage:
 *   const client = new JsDebugClient({ protocol: "js-debug", host: "127.0.0.1", port: 9229 });
 *   await client.connect();
 */

import type { DebugConfig } from "../../types/config.js";
import type { PerfTargetHint } from "../../types/perf.js";
import { CdpDebugClient } from "./cdp-client.js";
import { resolveCdpPort } from "./adapter.js";

/**
 * JsDebug client implementation over the Node.js CDP inspector
 */
export class JsDebugClient extends CdpDebugClient {
  constructor(config: DebugConfig) {
    super(config);
  }

  /**
   * JavaScript-specific: Evaluate a console expression
   * (inherits eval for frame-bound evaluation; this variant is global)
   */
  override async jsEval(expression: string, context: "repl" | "hover" | "watch" = "repl"): Promise<{ result: string; type: string }> {
    return super.jsEval(expression, context);
  }

  /**
   * JavaScript-specific: Get runtime info (e.g., Node.js version)
   */
  override async getRuntimeInfo(): Promise<{ runtime: string; version: string; description: string }> {
    return super.getRuntimeInfo();
  }

  async resolvePerfTargetHint(): Promise<PerfTargetHint | null> {
    return {
      cdpPort: resolveCdpPort(this.config),
      host: this.config.host,
      runtime: "js",
      source: "endpoint",
    };
  }

  supportsPerf(): boolean {
    return true;
  }
}
