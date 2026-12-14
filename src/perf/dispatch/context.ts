/**
 * Dispatch context and handler contract
 */

import type { PerfAnalyzer } from "../analysis/analyzer.js";
import type { PerfTarget } from "../types/index.js";
import type { DispatchOptions } from "../dispatch.js";

/** State shared by every capability handler */
export interface DispatchContext {
  analyzer: PerfAnalyzer;
  capabilityName: string;
  target: PerfTarget | undefined;
  t: PerfTarget;
  options: DispatchOptions;
}

/** A handler for one or more canonical capability names */
export type CapabilityHandler = (context: DispatchContext) => Promise<unknown>;
