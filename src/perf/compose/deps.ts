/**
 * Shared compose dependencies
 *
 * Compose workflows accept an optional command runner so daemon / SSH
 * execution reaches the profilers they construct. Absent runner means
 * local execution, unchanged from before.
 */

import type { PerfConfig } from "../../types/config.js";
import type { ExternalCommandRunner } from "../runners/runner.js";

/** Dependencies accepted by compose workflows */
export interface PerfComposeDeps {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}
