/**
 * SDK perf format
 *
 * String rendering for perf results. All methods return strings and never
 * write to stdout, mirroring the debug format module contract.
 */

import { renderResultMarkdown, renderCapabilityListMarkdown } from "../../perf/output/markdown/index.js";
import type { PerfCapability } from "../../perf/catalog/index.js";
import type { CpuProfile, MemoryProfile } from "../../perf/types/index.js";
import type { ThreadDump } from "../../perf/types/index.js";
import type { GateResult } from "../../perf/gate/threshold.js";
import type { DoctorReport } from "../../perf/diagnostics/doctor.js";

/** Options for perf formatting */
export interface PerfFormatOptions {
  top?: number;
}

/** Create the perf format module */
export function createPerfFormat() {
  return {
    /** Render any perf result object as Markdown */
    markdown(kind: string, value: unknown, options?: PerfFormatOptions): string {
      return renderResultMarkdown(kind, value, options ?? {});
    },
    /** Render any JSON-serializable value */
    json(value: unknown, pretty = true): string {
      return JSON.stringify(value, null, pretty ? 2 : undefined);
    },
    /** Render CPU hotspots as a Markdown section */
    cpu(profile: CpuProfile, options?: PerfFormatOptions): string {
      return renderResultMarkdown("cpu.profile", profile, options ?? {});
    },
    /** Render memory allocations as a Markdown section */
    memory(profile: MemoryProfile, options?: PerfFormatOptions): string {
      return renderResultMarkdown("mem.profile", profile, options ?? {});
    },
    /** Render a thread dump as a Markdown section */
    threads(dump: ThreadDump, options?: PerfFormatOptions): string {
      return renderResultMarkdown("thread.dump", dump, options ?? {});
    },
    /** Render a regression gate result as a Markdown section */
    gate(result: GateResult, options?: PerfFormatOptions): string {
      return renderResultMarkdown("gate", result, options ?? {});
    },
    /** Render a doctor report as a Markdown section */
    doctor(report: DoctorReport, options?: PerfFormatOptions): string {
      return renderResultMarkdown("doctor", report, options ?? {});
    },
    /** Render the capability catalog as grouped Markdown tables */
    capabilities(capabilities: readonly PerfCapability[]): string {
      return renderCapabilityListMarkdown(capabilities);
    },
  } as const;
}

/** Type of the perf format module */
export type PerfFormatModule = ReturnType<typeof createPerfFormat>;
