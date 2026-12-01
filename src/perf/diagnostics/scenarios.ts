/**
 * Diagnose scenarios
 *
 * A scenario selects which signals to collect and how much time to spend.
 * `auto` starts with low-cost signals and lets the verdict rules choose.
 */

/** Supported diagnose scenarios */
export type DiagnoseScenario =
  | "auto"
  | "cpu-high"
  | "memory-leak"
  | "gc-pause"
  | "hang"
  | "io-slow"
  | "startup";

/** Plan for a scenario */
export interface ScenarioPlan {
  name: DiagnoseScenario;
  description: string;
  includeCpuProfile: boolean;
  cpuDurationMs: number;
  gcDurationMs: number;
  gcIntervalMs: number;
}

const SCENARIOS: Record<DiagnoseScenario, ScenarioPlan> = {
  auto: {
    name: "auto",
    description: "Low-cost signals first, then the highest-risk capability",
    includeCpuProfile: true,
    cpuDurationMs: 3000,
    gcDurationMs: 5000,
    gcIntervalMs: 1000,
  },
  "cpu-high": {
    name: "cpu-high",
    description: "CPU saturation, top threads and off-CPU",
    includeCpuProfile: true,
    cpuDurationMs: 5000,
    gcDurationMs: 4000,
    gcIntervalMs: 1000,
  },
  "memory-leak": {
    name: "memory-leak",
    description: "Heap usage, RSS timeline and object growth",
    includeCpuProfile: false,
    cpuDurationMs: 3000,
    gcDurationMs: 5000,
    gcIntervalMs: 1000,
  },
  "gc-pause": {
    name: "gc-pause",
    description: "GC count, pause time and heap pressure",
    includeCpuProfile: false,
    cpuDurationMs: 3000,
    gcDurationMs: 8000,
    gcIntervalMs: 500,
  },
  hang: {
    name: "hang",
    description: "Thread stacks, deadlocks and blocked threads",
    includeCpuProfile: false,
    cpuDurationMs: 3000,
    gcDurationMs: 3000,
    gcIntervalMs: 1000,
  },
  "io-slow": {
    name: "io-slow",
    description: "IO bytes and system load",
    includeCpuProfile: false,
    cpuDurationMs: 3000,
    gcDurationMs: 3000,
    gcIntervalMs: 1000,
  },
  startup: {
    name: "startup",
    description: "Startup-window CPU, class loading and GC",
    includeCpuProfile: true,
    cpuDurationMs: 5000,
    gcDurationMs: 5000,
    gcIntervalMs: 500,
  },
};

/** Resolve a scenario name, defaulting to `auto` */
export function resolveScenario(value: string | undefined): ScenarioPlan {
  if (value === undefined || value.trim() === "") {
    return SCENARIOS.auto;
  }
  const key = value.trim().toLowerCase() as DiagnoseScenario;
  const plan = SCENARIOS[key];
  if (plan === undefined) {
    throw new Error(
      `Unknown scenario '${value}'. Use one of: ${Object.keys(SCENARIOS).join(", ")}.`,
    );
  }
  return plan;
}

/** List scenario names */
export function listScenarios(): DiagnoseScenario[] {
  return Object.keys(SCENARIOS) as DiagnoseScenario[];
}
