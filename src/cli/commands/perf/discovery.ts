import type { Command, PerfCommandContext, PerfTargetOptions } from "./shared.js";
import { targetFlags } from "./meta.js";

type Shared = typeof import("./shared.js");

/** Perf-domain helpers load on first execution, not at registration time. */
const loadShared = (): Promise<Shared> => import("./shared.js");

export function registerDiscoveryCommands(perf: Command, context: PerfCommandContext): void {
  // ─── Capability discovery ───────────────────────────────────────────────

  perf
    .command("capabilities")
    .alias("list")
    .description("List sampling capabilities for `run` (for history use `history list`)")
    .option("--group <group>", "Filter by group: cpu, memory, thread, gc, trace, io, system, vm, diagnostics, language, tool")
    .option("--preferred", "Only show generic entries recommended first")
    .option("--runtime <runtime>", "Filter by runtime")
    .option("--format <format>", "Output format: text, json, md or markdown")
    .option("--output-file <path>", "Write the listing to a file")
    .action(async (options: PerfTargetOptions & { preferred?: boolean }) => {
      const {
        filterPerfCapabilities,
        handleFailure,
        outputModeOf,
        perfCommandState,
        renderCapabilityListMarkdown,
        runtimeOf,
        resolveOutputPath,
        writeOutputFile,
      } = await loadShared();
      try {
        const runtime = runtimeOf(options.runtime);
        const capabilities = filterPerfCapabilities({
          ...(options.group === undefined ? {} : { group: options.group }),
          ...(runtime === undefined ? {} : { runtime }),
          ...(options.preferred === true ? { preferredOnly: true } : {}),
        });
        const json = options.json === true || perfCommandState.format === "json";
        const content = json
          ? `${JSON.stringify(capabilities, null, 2)}\n`
          : renderCapabilityListMarkdown(capabilities);
        process.stdout.write(content);
        await writeOutputFile(resolveOutputPath(options), content);
      } catch (error) {
        handleFailure(error, outputModeOf(options, context));
      }
    });

  perf
    .command("agent")
    .description("Emit the machine-readable capability manifest for AI agents (sampling capabilities, not run history)")
    .argument("[capability]", "Restrict the manifest to one capability")
    .option("--group <group>", "Filter by capability group")
    .option("--preferred", "Only include generic entries recommended first")
    .option("--runtime <runtime>", "Filter by runtime")
    .option("--format <format>", "Output format: json, md or markdown")
    .option("--output-file <path>", "Write the manifest to a file")
    .action(async (capability: string | undefined, options: PerfTargetOptions & { preferred?: boolean }) => {
      const {
        PerfError,
        PerfErrorCode,
        buildAgentManifest,
        filterPerfCapabilities,
        getPerfCapability,
        handleFailure,
        outputModeOf,
        perfCommandState,
        renderAgentManifestMarkdown,
        runtimeOf,
        suggestPerfCapabilities,
        resolveOutputPath,
        writeOutputFile,
      } = await loadShared();
      const outputMode = outputModeOf(options, context);
      try {
        let capabilities = filterPerfCapabilities({
          ...(options.group === undefined ? {} : { group: options.group }),
          ...(options.runtime === undefined ? {} : { runtime: runtimeOf(options.runtime) }),
          ...(options.preferred === true ? { preferredOnly: true } : {}),
        });
        if (capability !== undefined) {
          const entry = getPerfCapability(capability);
          if (entry === undefined) {
            throw new PerfError(
              PerfErrorCode.InvalidInput,
              `Unknown capability '${capability}'`,
              suggestPerfCapabilities(capability).map((name) => `Did you mean '${name}'?`),
            );
          }
          capabilities = [entry];
        }
        const manifest = buildAgentManifest(capabilities);
        const json = options.json === true || perfCommandState.format === "json";
        const content = json
          ? `${JSON.stringify(manifest, null, 2)}\n`
          : renderAgentManifestMarkdown(manifest);
        process.stdout.write(content);
        await writeOutputFile(resolveOutputPath(options), content);
      } catch (error) {
        handleFailure(error, outputMode);
      }
    });

  targetFlags(
    perf
      .command("doctor")
      .description("Check tools, permissions, config and endpoints without sampling (preflight before `run`/`diagnose`)"),
  ).action(async (options: PerfTargetOptions) => {
    const {
      createAnalyzer,
      handleFailure,
      hasTargetFlag,
      outputModeOf,
      perfCommandState,
      renderResultMarkdown,
      resolveTarget,
      runDoctor,
      wrapPerfResult,
      resolveOutputPath,
      writeOutputFile,
    } = await loadShared();
    const outputMode = outputModeOf(options, context);
    try {
      const analyzer = createAnalyzer(options, context);
      const target = hasTargetFlag(options)
        ? await resolveTarget(options, context)
        : undefined;
      const report = await runDoctor({
        config: analyzer.config,
        ...(target === undefined ? {} : { target }),
      });
      const json = outputMode === "json" || perfCommandState.format === "json";
      const content = json
        ? `${JSON.stringify(perfCommandState.envelope ? wrapPerfResult("doctor", report) : report, null, 2)}\n`
        : renderResultMarkdown("doctor", report);
      process.stdout.write(content);
      await writeOutputFile(resolveOutputPath(options), content);
    } catch (error) {
      handleFailure(error, outputMode);
    }
  });
}
