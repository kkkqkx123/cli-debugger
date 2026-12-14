/**
 * NativeProfiler option and result types
 */

import type { PerfConfig } from "../../../types/config.js";
import type { ExternalCommandRunner } from "../../runners/runner.js";
import type { CpuProfile, SymbolizationSummary } from "../../types/index.js";

/** Options for NativeProfiler */
export interface NativeProfilerOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for the one-shot symbolization pipeline */
export interface SymbolizePipelineOptions {
  /** Explicit binary override; otherwise resolved from the target process */
  binary?: string;
  /** debuginfod server URL; falls back to config and environment */
  debuginfodUrl?: string;
  /** Independent timeout for symbolizer invocations */
  timeout?: number;
  /** Runner override (daemon / SSH targets run on the target host) */
  runner?: ExternalCommandRunner;
  /** Maximum unique addresses per symbolizer invocation batch */
  maxBatchSize?: number;
}

/** Result of the symbolization pipeline */
export interface SymbolizedProfile {
  profile: CpuProfile;
  symbolization: SymbolizationSummary;
}
