/**
 * NativeProfiler collaborator: FtraceOps
 *
 * Thin orchestrator for `native.ftrace`: enforces consent, then delegates
 * recording/reporting to the selected ftrace backend (trace-cmd by default via
 * the backend registry). No kernel ftrace access lives here - the backend owns
 * that.
 */

import type { NativeContext } from "./context.js";
import { selectFtraceBackend } from "./ftrace-backends.js";
import type { FtraceTracer } from "../../tools/trace.js";
import type { FunctionTrace, PerfTarget } from "../../types/index.js";

export class FtraceOps {
  constructor(private readonly ctx: NativeContext) {}

  /** Function / function_graph tracing via the selected ftrace backend */
  async ftrace(
    target: PerfTarget,
    options: { tracer?: FtraceTracer; durationMs?: number; timeout?: number } = {},
  ): Promise<FunctionTrace> {
    this.ctx.requireConsent("trace-cmd");
    const backend = selectFtraceBackend(this.ctx);
    return backend.trace(this.ctx, target, options);
  }
}
