/**
 * NativeProfiler collaborator: FtraceOps
 *
 * Thin orchestrator for `native.ftrace`: enforces consent, records through
 * trace-cmd, parses the report and cleans up the trace.dat artifact. No
 * kernel ftrace access lives here - trace-cmd owns that.
 */

import type { NativeContext } from "./context.js";
import { removeArtifact } from "../../store/artifacts.js";
import { parseTraceCmdReport } from "../../parsers/native/trace-cmd.js";
import {
  runTraceCmdRecord,
  runTraceCmdReport,
} from "../../tools/trace.js";
import type { FtraceTracer } from "../../tools/trace.js";
import type { FunctionTrace, PerfTarget } from "../../types/index.js";

export class FtraceOps {
  constructor(private readonly ctx: NativeContext) {}

  /** Function / function_graph tracing via trace-cmd */
  async ftrace(
    target: PerfTarget,
    options: { tracer?: FtraceTracer; durationMs?: number; timeout?: number } = {},
  ): Promise<FunctionTrace> {
    this.ctx.requireConsent("trace-cmd");
    const tracer = options.tracer ?? "function_graph";
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runTraceCmdRecord(target.pid, {
      tracer,
      durationMs,
      timeout: this.ctx.timeoutFor(options.timeout) + durationMs,
      ...(this.ctx.config.outputDir === undefined
        ? {}
        : { outputDir: this.ctx.config.outputDir }),
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
      ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
    });
    try {
      const report = await runTraceCmdReport(dataFile, {
        timeout: this.ctx.timeoutFor(options.timeout),
        ...(this.ctx.toolPaths() === undefined
          ? {}
          : { toolPaths: this.ctx.toolPaths() }),
        ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
      });
      return parseTraceCmdReport(`${report.stdout}\n${report.stderr}`, {
        tracer,
        durationMs,
      });
    } finally {
      await removeArtifact(this.ctx.runner, dataFile);
    }
  }
}
