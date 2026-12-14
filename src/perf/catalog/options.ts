/**
 * Capability option descriptors
 *
 * Shared option metadata referenced by the catalog data table. Extracted from
 * entries.ts so the static data and the option descriptors evolve apart.
 */

import type { PerfCapabilityOption } from "./definition.js";

export const DURATION: PerfCapabilityOption = {
  flag: "--duration",
  value: "<time>",
  description: "Sampling duration, e.g. 8000, 5s or 2m",
};

export const TOP: PerfCapabilityOption = {
  flag: "--top",
  value: "<n>",
  description: "Number of rows to keep",
};