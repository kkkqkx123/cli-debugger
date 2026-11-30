/**
 * Perf configuration presets
 */

import { PerfConfigSchema } from "../types/config.js";
import type { PerfConfig } from "../types/config.js";

/** Quick-start configuration presets keyed by runtime */
export const PerfPresets = {
  jvm: {
    timeout: 30_000,
    allowDestructive: false,
  },
  go: {
    goPprofEndpoint: "http://127.0.0.1:6060/debug/pprof/",
  },
  python: {
    timeout: 30_000,
    sampleInterval: 1_000,
  },
  node: {
    nodeInspectorPort: 9229,
  },
  native: {
    allowDestructive: false,
  },
  rust: {
    timeout: 30_000,
    allowDestructive: false,
  },
  dotnet: {
    timeout: 30_000,
    dotnetMonitorEndpoint: "http://127.0.0.1:52323",
    allowDestructive: false,
  },
  ruby: {
    timeout: 30_000,
    rubySampler: "rbspy",
    allowDestructive: false,
  },
  php: {
    timeout: 30_000,
    allowDestructive: false,
  },
} satisfies Record<string, Partial<PerfConfig>>;

/** Validate and fill defaults for a partial perf configuration */
export function resolvePerfConfig(partial: Partial<PerfConfig> = {}): PerfConfig {
  return PerfConfigSchema.parse(partial);
}

/** Merge a partial configuration over an existing one */
export function mergePerfConfig(
  base: PerfConfig,
  partial: Partial<PerfConfig> = {},
): PerfConfig {
  return PerfConfigSchema.parse({ ...base, ...partial });
}