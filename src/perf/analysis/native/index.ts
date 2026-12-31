/**
 * NativeProfiler — native enhanced analysis
 *
 * Wraps valgrind, perf and symbolization helpers. The heavy lifting lives in
 * dedicated collaborators that share one NativeContext; this class keeps the
 * public method surface stable.
 */

export * from "./symbols.js";
export * from "./types.js";
import { createNativeContext } from "./context.js";
import { ValgrindOps } from "./valgrind.js";
import { StackOps } from "./stacks.js";
import { SymbolizerOps } from "./symbolizer.js";
import { PerfOps } from "./perf-ops.js";
import { ToolOps } from "./tool-ops.js";
import { FtraceOps } from "./ftrace-ops.js";
import type { NativeProfilerOptions } from "./types.js";

export class NativeProfiler {
  private readonly valgrind: ValgrindOps;
  private readonly stacks: StackOps;
  private readonly symbolizer: SymbolizerOps;
  private readonly perf: PerfOps;
  private readonly tools: ToolOps;
  private readonly ftraceOps: FtraceOps;

  constructor(options: NativeProfilerOptions = {}) {
    const ctx = createNativeContext(options.config ?? {}, options.runner);
    this.valgrind = new ValgrindOps(ctx);
    this.stacks = new StackOps(ctx);
    this.symbolizer = new SymbolizerOps(ctx);
    this.perf = new PerfOps(ctx);
    this.tools = new ToolOps(ctx);
    this.ftraceOps = new FtraceOps(ctx);
  }

  cachegrind(
    ...args: Parameters<ValgrindOps["cachegrind"]>
  ): ReturnType<ValgrindOps["cachegrind"]> {
    return this.valgrind.cachegrind(...args);
  }

  callgrind(
    ...args: Parameters<ValgrindOps["callgrind"]>
  ): ReturnType<ValgrindOps["callgrind"]> {
    return this.valgrind.callgrind(...args);
  }

  helgrind(
    ...args: Parameters<ValgrindOps["helgrind"]>
  ): ReturnType<ValgrindOps["helgrind"]> {
    return this.valgrind.helgrind(...args);
  }

  drd(...args: Parameters<ValgrindOps["drd"]>): ReturnType<ValgrindOps["drd"]> {
    return this.valgrind.drd(...args);
  }

  gdbStack(
    ...args: Parameters<StackOps["gdbStack"]>
  ): ReturnType<StackOps["gdbStack"]> {
    return this.stacks.gdbStack(...args);
  }

  euStack(
    ...args: Parameters<StackOps["euStack"]>
  ): ReturnType<StackOps["euStack"]> {
    return this.stacks.euStack(...args);
  }

  pstack(
    ...args: Parameters<StackOps["pstack"]>
  ): ReturnType<StackOps["pstack"]> {
    return this.stacks.pstack(...args);
  }

  symbolize(
    ...args: Parameters<SymbolizerOps["symbolize"]>
  ): ReturnType<SymbolizerOps["symbolize"]> {
    return this.symbolizer.symbolize(...args);
  }

  resolveCandidateBinaries(
    ...args: Parameters<SymbolizerOps["resolveCandidateBinaries"]>
  ): ReturnType<SymbolizerOps["resolveCandidateBinaries"]> {
    return this.symbolizer.resolveCandidateBinaries(...args);
  }

  resolveSymbolizerTool(
    ...args: Parameters<SymbolizerOps["resolveSymbolizerTool"]>
  ): ReturnType<SymbolizerOps["resolveSymbolizerTool"]> {
    return this.symbolizer.resolveSymbolizerTool(...args);
  }

  resolveDebuginfodUrl(
    ...args: Parameters<SymbolizerOps["resolveDebuginfodUrl"]>
  ): ReturnType<SymbolizerOps["resolveDebuginfodUrl"]> {
    return this.symbolizer.resolveDebuginfodUrl(...args);
  }

  symbolizeProfile(
    ...args: Parameters<SymbolizerOps["symbolizeProfile"]>
  ): ReturnType<SymbolizerOps["symbolizeProfile"]> {
    return this.symbolizer.symbolizeProfile(...args);
  }

  symbolQuality(
    ...args: Parameters<SymbolizerOps["symbolQuality"]>
  ): ReturnType<SymbolizerOps["symbolQuality"]> {
    return this.symbolizer.symbolQuality(...args);
  }

  c2c(...args: Parameters<PerfOps["c2c"]>): ReturnType<PerfOps["c2c"]> {
    return this.perf.c2c(...args);
  }

  offCpu(
    ...args: Parameters<PerfOps["offCpu"]>
  ): ReturnType<PerfOps["offCpu"]> {
    return this.perf.offCpu(...args);
  }

  perfMem(
    ...args: Parameters<PerfOps["perfMem"]>
  ): ReturnType<PerfOps["perfMem"]> {
    return this.perf.perfMem(...args);
  }

  perfSched(
    ...args: Parameters<PerfOps["perfSched"]>
  ): ReturnType<PerfOps["perfSched"]> {
    return this.perf.perfSched(...args);
  }

  annotate(
    ...args: Parameters<PerfOps["annotate"]>
  ): ReturnType<PerfOps["annotate"]> {
    return this.perf.annotate(...args);
  }

  perfScript(
    ...args: Parameters<PerfOps["perfScript"]>
  ): ReturnType<PerfOps["perfScript"]> {
    return this.perf.perfScript(...args);
  }

  perfTrace(
    ...args: Parameters<PerfOps["perfTrace"]>
  ): ReturnType<PerfOps["perfTrace"]> {
    return this.perf.perfTrace(...args);
  }

  ftrace(
    ...args: Parameters<FtraceOps["ftrace"]>
  ): ReturnType<FtraceOps["ftrace"]> {
    return this.ftraceOps.ftrace(...args);
  }

  gprof(...args: Parameters<ToolOps["gprof"]>): ReturnType<ToolOps["gprof"]> {
    return this.tools.gprof(...args);
  }

  bpftrace(
    ...args: Parameters<ToolOps["bpftrace"]>
  ): ReturnType<ToolOps["bpftrace"]> {
    return this.tools.bpftrace(...args);
  }

  bccTool(
    ...args: Parameters<ToolOps["bccTool"]>
  ): ReturnType<ToolOps["bccTool"]> {
    return this.tools.bccTool(...args);
  }
}
