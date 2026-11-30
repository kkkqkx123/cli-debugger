/**
 * PerfProber — target discovery
 */

import type { DebugProtocol } from "../../protocol/base.js";
import { supportsPerf } from "../capability.js";
import { parseJps } from "../parsers/jps.js";
import { getPerfTool } from "../registry.js";
import type { TargetResolver } from "../target.js";
import type { JdkProcess, PerfTarget, PerfTargetHint } from "../types.js";

/** Options for PerfProber */
export interface PerfProberOptions {
  resolver: TargetResolver;
  resolveTargetHint?: () => Promise<PerfTargetHint | null>;
  sessionId?: string;
}

/** Resolve performance targets from PID, port, name, endpoint or session */
export class PerfProber {
  private readonly resolver: TargetResolver;
  private readonly resolveTargetHint:
    (() => Promise<PerfTargetHint | null>) | undefined;
  private readonly sessionId: string | undefined;

  constructor(options: PerfProberOptions) {
    this.resolver = options.resolver;
    this.resolveTargetHint = options.resolveTargetHint;
    this.sessionId = options.sessionId;
  }

  /** Resolve by PID */
  async pid(pid: number): Promise<PerfTarget> {
    return this.resolver.byPid(pid, this.sessionExtras());
  }

  /** Resolve by listening port */
  async byPort(port: number): Promise<PerfTarget> {
    return this.resolver.byPort(port, this.sessionExtras());
  }

  /** Resolve by process name; requires exactly one match */
  async byName(pattern: string): Promise<PerfTarget> {
    return this.resolver.byName(pattern, this.sessionExtras());
  }

  /** Resolve by HTTP / CDP endpoint URL */
  async byEndpoint(
    endpoint: string,
    options: { runtime?: PerfTarget["runtime"] } = {},
  ): Promise<PerfTarget> {
    return this.resolver.byEndpoint(endpoint, {
      ...this.sessionExtras(),
      ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    });
  }

  /** List all targets matching a process name */
  async listByName(pattern: string): Promise<PerfTarget[]> {
    return this.resolver.listByName(pattern);
  }

  /** Resolve from a debug session client */
  async fromSession(client: DebugProtocol): Promise<PerfTarget | null> {
    if (!supportsPerf(client)) {
      return null;
    }
    const hint = await client.resolvePerfTargetHint?.();
    if (hint === null || hint === undefined) {
      return null;
    }
    return this.resolver.resolveFromHint(hint, this.sessionExtras());
  }

  /** Resolve from the bound session hint */
  async currentTarget(): Promise<PerfTarget | null> {
    if (this.resolveTargetHint === undefined) {
      return null;
    }
    const hint = await this.resolveTargetHint();
    if (hint === null) {
      return null;
    }
    return this.resolver.resolveFromHint(hint, this.sessionExtras());
  }

  /** List JVM processes using jps -l -v */
  async listJvms(): Promise<JdkProcess[]> {
    const tool = getPerfTool("jps");
    if (tool === undefined) {
      return [];
    }
    const result = await tool.run({ args: ["-l", "-v"] });
    return parseJps(result.stdout);
  }

  private sessionExtras(): { sessionId?: string } {
    return this.sessionId === undefined ? {} : { sessionId: this.sessionId };
  }
}
