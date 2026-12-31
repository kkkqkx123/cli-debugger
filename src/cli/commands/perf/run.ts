import type { Command, PerfCapability, PerfCommandContext, PerfTargetOptions } from "./shared.js";
import { assertPerfEnum, assertPerfFormat, validateCapabilityFlags } from "./options.js";
import { targetFlags } from "./meta.js";

type Shared = typeof import("./shared.js");

/** Perf-domain helpers load on first execution, not at registration time. */
const loadShared = (): Promise<Shared> => import("./shared.js");

export function registerRunCommands(perf: Command, context: PerfCommandContext): void {
  // ─── Canonical capability dispatcher (delegates to the shared perf dispatcher) ───

  const runCapability = async (
    capability: PerfCapability,
    options: PerfTargetOptions,
  ): Promise<unknown> => {
    const { createAnalyzer, perfCommandState, resolveTarget, toDispatchOptions } = await loadShared();
    const { dispatchPerfCapability, capabilityNeedsTarget } = await import("../../../perf/dispatch.js");
    const analyzer = createAnalyzer(
      capability.destructive === true ? { ...options, allowDestructive: true } : options,
      context,
    );
    const target = capabilityNeedsTarget(capability.name)
      ? await resolveTarget(options, context)
      : undefined;
    return dispatchPerfCapability(
      analyzer,
      capability.name,
      target,
      toDispatchOptions(options, perfCommandState.format),
    );
  };

  targetFlags(
    perf
      .command("run")
      .description("Run a canonical capability, e.g. `dap perf run cpu.profile --pid 3421`")
      .argument("<capability>", "Capability name from `dap perf list`")
      .option("--interval <ms>", "Sampling interval")
      .option("--top <n>", "Number of rows to keep")
      .option("--live", "Trigger a full GC before a histogram (destructive)")
      .option("--file <path>", "Input or output file")
      .option("--log <path>", "Existing GC log")
      .option("--settings <profile>", "JFR settings")
      .option("--event <event>", "async-profiler event: cpu, wall, alloc or lock")
      .option("--cmd <command>", "jattach command")
      .option("--only-deadlocks", "Only report deadlocks")
      .option("--samples <n>", "Number of stack dumps")
      .option("--tool <tool>", "Tool selector")
      .option("--mode <mode>", "Profiler mode: cpu, wall or object")
      .option("--command <command...>", "Command to wrap for launch-style capabilities")
      .option("--capture <scope>", "Baseline capture scope")
      .option("--baseline-file <path>", "Existing baseline file")
      .option("--out <path>", "Output file")
      .option("--dir <path>", "Project directory")
      .option("--bench-time <time>", "Benchmark time")
      .option("--profiles <list>", "Benchmark profiles")
      .option("--folded <path>", "Folded-stacks input file")
      .option("--pprof <path>", "Raw pprof input file")
      .option("--url <url>", "Ingest URL for folded text")
      .option("--server <address>", "Pyroscope / Alloy collector address")
      .option("--app <name>", "Application name (alias: --app-name)")
      .option("--app-name <name>", "Application name for push.continuous")
      .option("--symbolize", "Post-process folded stacks with the native symbolization pipeline")
      .option("--binary <path>", "Explicit unstripped binary for symbolization")
      .option("--debuginfod-url <url>", "debuginfod server URL for system-library symbols")
      .option("--symbol <name>", "Symbol filter for native.annotate")
      .option("--script-format <format>", "perf script output form: folded or raw")
      .option("--tracer <tracer>", "ftrace tracer: function or function_graph"),
  ).action(async (capabilityName: string, options: PerfTargetOptions) => {
    const {
      PerfError,
      PerfErrorCode,
      confirmDestructive,
      getPerfCapability,
      handleFailure,
      outputModeOf,
      perfCommandState,
      renderResultMarkdown,
      suggestPerfCapabilities,
      wrapPerfResult,
      writeOutputFile,
    } = await loadShared();
    const outputMode = outputModeOf(options, context);
    try {
      const capability = getPerfCapability(capabilityName);
      if (capability === undefined) {
        throw new PerfError(
          PerfErrorCode.InvalidInput,
          `Unknown capability '${capabilityName}'`,
          [
            ...suggestPerfCapabilities(capabilityName).map((name) => `Did you mean '${name}'?`),
            "Run `dap perf list` to see all capabilities.",
          ],
        );
      }
      assertPerfFormat(options.format);
      assertPerfEnum("--event", options.event, ["cpu", "wall", "alloc", "lock"]);
      assertPerfEnum("--mode", options.mode, ["cpu", "wall", "object"]);
      assertPerfEnum("--capture", options.capture, ["cpu", "memory", "gc", "system", "full"]);
      assertPerfEnum("--script-format", options.scriptFormat, ["folded", "raw"]);
      assertPerfEnum("--tracer", options.tracer, ["function", "function_graph"]);
      validateCapabilityFlags(capability, options as unknown as Record<string, unknown>);
      if (capability.destructive === true || (capability.name === "mem.histo" && options.live === true)) {
        confirmDestructive(options, capability.name, outputMode);
      }
      const result = await runCapability(capability, options);
      const content = perfCommandState.format === "md"
        ? renderResultMarkdown(capability.name, result)
        : `${JSON.stringify(perfCommandState.envelope ? wrapPerfResult(capability.name, result) : result, null, 2)}\n`;
      process.stdout.write(content);
      await writeOutputFile(options.output ?? options.outputFile, content);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });
}
