/**
 * Runtime profiler provider registry
 *
 * Collapses per-runtime dispatch into a registry so new languages only
 * register a provider instead of touching every compose function. Compose
 * first asks the provider for the target runtime and falls back to the
 * legacy branches when no provider exists.
 */

import type { PerfConfig } from "../../types/config.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import type {
  CpuProfile,
  GcAnalysisResult,
  GoroutineDump,
  MemoryProfile,
  OffCpuProfile,
  PerfRuntime,
  PerfTarget,
  PyStackTrace,
  ThreadDump,
} from "../types/index.js";

/** Thread data accepted by checkup for a provider */
export type RuntimeThreadDump = ThreadDump | GoroutineDump | PyStackTrace[];

/** CPU options passed to a provider */
export interface RuntimeCpuOptions {
  durationMs?: number;
  frequency?: number;
  outputDir?: string;
  outputFile?: string;
  timeout?: number;
  /** Launch command for runtimes that fall back to wrapped profiling */
  command?: string[];
}

/** Memory options passed to a provider */
export interface RuntimeMemoryOptions {
  durationMs?: number;
  top?: number;
  outputFile?: string;
  command?: string[];
  timeout?: number;
}

/** GC options passed to a provider */
export interface RuntimeGcOptions {
  durationMs?: number;
  intervalMs?: number;
  traceGcLog?: string;
}

/** Thread options passed to a provider */
export interface RuntimeThreadOptions {
  timeout?: number;
}

/** Off-CPU options passed to a provider */
export interface RuntimeOffCpuOptions {
  durationMs?: number;
  timeout?: number;
}

/** Shared provider context */
export interface RuntimeProviderContext {
  config?: Partial<PerfConfig>;
  /** Command runner for daemon / SSH execution (absent => local) */
  runner?: ExternalCommandRunner;
}

/** Language-specific profiler provider */
export interface RuntimeProfilerProvider {
  runtime: PerfRuntime;
  /** Optional runtime detection using target metadata */
  detect?(target: PerfTarget): Promise<boolean>;
  cpu?(
    target: PerfTarget,
    options: RuntimeCpuOptions,
    context: RuntimeProviderContext,
  ): Promise<CpuProfile | null>;
  memory?(
    target: PerfTarget,
    options: RuntimeMemoryOptions,
    context: RuntimeProviderContext,
  ): Promise<MemoryProfile | null>;
  gc?(
    target: PerfTarget,
    options: RuntimeGcOptions,
    context: RuntimeProviderContext,
  ): Promise<GcAnalysisResult | null>;
  threads?(
    target: PerfTarget,
    options: RuntimeThreadOptions,
    context: RuntimeProviderContext,
  ): Promise<RuntimeThreadDump | null>;
  offCpu?(
    target: PerfTarget,
    options: RuntimeOffCpuOptions,
    context: RuntimeProviderContext,
  ): Promise<OffCpuProfile | null>;
}

const registry = new Map<PerfRuntime, RuntimeProfilerProvider>();

/** Register a runtime provider */
export function registerRuntimeProvider(provider: RuntimeProfilerProvider): void {
  if (!provider || provider.runtime.trim() === "") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Runtime provider must declare a runtime",
      ["Provide a non-empty runtime value."],
    );
  }
  if (registry.has(provider.runtime)) {
    throw new PerfError(
      PerfErrorCode.AlreadyRegistered,
      `Runtime provider '${provider.runtime}' is already registered`,
      [`Unregister '${provider.runtime}' before registering it again.`],
    );
  }
  registry.set(provider.runtime, provider);
}

/** Unregister a runtime provider */
export function unregisterRuntimeProvider(runtime: PerfRuntime): boolean {
  return registry.delete(runtime);
}

/** Resolve the provider registered for a runtime */
export function resolveRuntimeProvider(
  runtime: PerfRuntime,
): RuntimeProfilerProvider | undefined {
  return registry.get(runtime);
}

/** List all registered providers */
export function listRuntimeProviders(): RuntimeProfilerProvider[] {
  return [...registry.values()];
}

/** Remove all providers (tests only) */
export function clearRuntimeProviders(): void {
  registry.clear();
}
