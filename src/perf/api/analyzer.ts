/**
 * PerfAnalyzer facade
 */

import type { PerfConfig } from "../../types/config.js";
import { mergePerfConfig, resolvePerfConfig } from "../presets.js";
import { TargetResolver } from "../target.js";
import type { PerfTargetHint } from "../types.js";
import { PerfProber } from "./prober.js";

/** Options for createPerfAnalyzer */
export interface PerfAnalyzerOptions {
  config?: Partial<PerfConfig>;
  /** Hint callback used by probe.currentTarget() */
  resolveTargetHint?: () => Promise<PerfTargetHint | null>;
  sessionId?: string;
  /** Inject a resolver (tests / daemon) */
  resolver?: TargetResolver;
}

/** Performance analysis facade */
export class PerfAnalyzer {
  config: PerfConfig;
  probe: PerfProber;
  private readonly resolveTargetHint: (() => Promise<PerfTargetHint | null>) | undefined;
  private readonly sessionId: string | undefined;
  private readonly resolverOverride: TargetResolver | undefined;

  constructor(options: PerfAnalyzerOptions = {}) {
    this.config = resolvePerfConfig(options.config);
    this.resolveTargetHint = options.resolveTargetHint;
    this.sessionId = options.sessionId;
    this.resolverOverride = options.resolver;
    const resolver =
      options.resolver ??
      new TargetResolver(
        this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome },
      );
    this.probe = new PerfProber({
      resolver,
      ...(options.resolveTargetHint === undefined
        ? {}
        : { resolveTargetHint: options.resolveTargetHint }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    });
  }

  /** Update configuration; rebuilds the internal resolver */
  configure(partial: Partial<PerfConfig>): this {
    this.config = mergePerfConfig(this.config, partial);
    if (this.resolverOverride === undefined) {
      const resolver = new TargetResolver(
        this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome },
      );
      this.probe = new PerfProber({
        resolver,
        ...(this.resolveTargetHint === undefined
          ? {}
          : { resolveTargetHint: this.resolveTargetHint }),
        ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      });
    }
    return this;
  }
}

/** Create a PerfAnalyzer */
export function createPerfAnalyzer(
  options: PerfAnalyzerOptions = {},
): PerfAnalyzer {
  return new PerfAnalyzer(options);
}