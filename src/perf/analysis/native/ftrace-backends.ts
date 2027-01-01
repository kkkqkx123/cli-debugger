/**
 * ftrace backend registry
 *
 * `native.ftrace` is a high-level wrapper over a kernel-tracing front-end. The
 * analyzer delegates recording/reporting to a backend so new front-ends can be
 * added without touching the analyzer. `trace-cmd` is the default (and, for
 * now, only) registered backend; the registry keeps the selection point stable
 * for future `perf`/perfetto backends.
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

/** Options accepted by an ftrace backend */
export interface FtraceBackendOptions {
  tracer?: FtraceTracer;
  durationMs?: number;
  timeout?: number;
}

/** A pluggable ftrace front-end */
export interface FtraceBackend {
  /** Backend identifier, also used in doctor/list output */
  readonly name: "trace-cmd" | "perf";
  /** Whether the backend's toolchain is usable in the current context */
  isAvailable(ctx: NativeContext): boolean;
  /** Record one bounded window and return a parsed function trace */
  trace(
    ctx: NativeContext,
    target: PerfTarget,
    options: FtraceBackendOptions,
  ): Promise<FunctionTrace>;
}

/** trace-cmd based backend (ftrace official front-end) */
export class TraceCmdBackend implements FtraceBackend {
  readonly name = "trace-cmd" as const;

  isAvailable(ctx: NativeContext): boolean {
    // Actual availability (tool present, tracefs mounted) is probed by the tool
    // layer at run time and surfaced as a guided PerfError; the registry keeps
    // trace-cmd as the preferred backend.
    void ctx;
    return true;
  }

  async trace(
    ctx: NativeContext,
    target: PerfTarget,
    options: FtraceBackendOptions,
  ): Promise<FunctionTrace> {
    const tracer = options.tracer ?? "function_graph";
    const durationMs = options.durationMs ?? 5000;
    const { dataFile } = await runTraceCmdRecord(target.pid, {
      tracer,
      durationMs,
      timeout: ctx.timeoutFor(options.timeout) + durationMs,
      ...(ctx.config.outputDir === undefined
        ? {}
        : { outputDir: ctx.config.outputDir }),
      ...(ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: ctx.toolPaths() }),
      ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    });
    try {
      const report = await runTraceCmdReport(dataFile, {
        timeout: ctx.timeoutFor(options.timeout),
        ...(ctx.toolPaths() === undefined
          ? {}
          : { toolPaths: ctx.toolPaths() }),
        ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
      });
      return parseTraceCmdReport(`${report.stdout}\n${report.stderr}`, {
        tracer,
        durationMs,
      });
    } finally {
      await removeArtifact(ctx.runner, dataFile);
    }
  }
}

/** Registered ftrace backends in preference order */
const DEFAULT_BACKEND: FtraceBackend = new TraceCmdBackend();

export const FTRACE_BACKENDS: readonly FtraceBackend[] = [DEFAULT_BACKEND];

/** Select the first available backend, defaulting to trace-cmd */
export function selectFtraceBackend(ctx: NativeContext): FtraceBackend {
  const backend = FTRACE_BACKENDS.find((candidate) => candidate.isAvailable(ctx));
  return backend ?? DEFAULT_BACKEND;
}
