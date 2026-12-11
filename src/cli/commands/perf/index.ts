/**
 * dap perf — performance analysis command group
 *
 * Resolves targets via --pid / --port / --name / --endpoint / --jmx /
 * --session, runs the matching PerfAnalyzer workflow and prints text or
 * JSON. High-risk commands need both allowDestructive config (or
 * --allow-destructive) and explicit --yes.
 *
 * Command groups are split by responsibility under this directory.
 */

import type { Command } from "commander";
import type { PerfCommandContext } from "./shared.js";
import { registerDiagnosisCommands } from "./diagnosis.js";
import { registerDiscoveryCommands } from "./discovery.js";
import { registerHistoryCommands } from "./history.js";
import { registerRunCommands } from "./run.js";

export function registerPerfCommands(
  program: Command,
  context: PerfCommandContext,
): void {
  const perf = program.command("perf").description("Performance analysis (prefer `run` with a capability; see `capabilities`)");

  perf.addHelpText(
    "after",
    [
      "",
      "Getting started:",
      "  doctor                     Check tools, permissions, endpoints and config without sampling",
      "  probe                      Discover processes or resolve a target (for history use `history list`)",
      "  capabilities               List sampling capabilities (alias: `list`)",
      "  run <capability>           Run one capability, e.g. `dap perf run cpu.profile --pid 3421`",
      "  diagnose                   One-shot triage with verdict and next actions",
      "  watch                      Continuous sampling with alerts",
      "",
      "History and delivery:",
      "  history list|show|rm       Stored runs (alias: `runs`)",
      "  history compare|trend      Diffs and metric trends (aliases: `compare`, `trend`)",
      "  report / bundle / gate     HTML reports, incident bundles and CI regression gates",
      "  artifacts                  Local profiling artifacts (list / clean)",
    ].join("\n"),
  );

  perf.hook("preAction", async (_thisCommand, actionCommand) => {
    // Load the shared helper module (and with it the perf domain) only when
    // a perf command actually executes, not when the CLI merely registers.
    const opts = actionCommand.optsWithGlobals() as {
      json?: boolean;
      format?: string;
      envelope?: boolean;
      jmxPassword?: string;
      jmxPasswordFile?: string;
    };
    const { applyJmxCredentials, formatFromOptions, perfCommandState, ensurePerfConfig, handleFailure } =
      await import("./shared.js");
    const { assertPerfFormat } = await import("./options.js");
    const outputMode = opts.json === true ? "json" : "text";
    try {
      assertPerfFormat(opts.format);
      await applyJmxCredentials(actionCommand, opts, outputMode);
    } catch (error) {
      handleFailure(error, outputMode);
    }
    perfCommandState.format = formatFromOptions(opts);
    perfCommandState.envelope = opts.envelope === true;
    await ensurePerfConfig();
  });

  registerDiscoveryCommands(perf, context);
  registerRunCommands(perf, context);
  registerDiagnosisCommands(perf, context);
  registerHistoryCommands(perf, context);
}
