/**
 * bpftrace helpers
 *
 * Single source for resolving the `bpftrace` executable, running a script in
 * either attach (`-p <pid>`) or bounded-sample mode, and classifying failures.
 * Both the capability path (`native.bpftrace`) and the syscall tracer path
 * share this module so execution, resolution and error handling do not drift.
 */

import { resolveExecutable } from "../runners/executable.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { CommandResult } from "../types/index.js";

/** Options for resolving the bpftrace executable */
export interface BpftraceResolveOptions {
  toolPaths?: Record<string, string>;
  runner?: ExternalCommandRunner;
}

/** Options shared by bpftrace invocations */
export interface BpftraceRunOptions {
  timeout?: number;
  maxOutputBytes?: number;
  runner?: ExternalCommandRunner;
}

/** Locate the bpftrace executable */
export function resolveBpftraceExecutable(
  options: BpftraceResolveOptions = {},
): string | undefined {
  return resolveExecutable("bpftrace", {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

/** Whether bpftrace failure output indicates a permission/capability problem */
export function isBpftracePermissionError(stderr: string): boolean {
  return /permission|denied|cap_bpf|cap_perfmon/i.test(stderr);
}

/** Reject an empty probe script before spawning bpftrace */
export function validateBpftraceScript(script: string): void {
  if (script.trim() === "") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "bpftrace script cannot be empty",
      [
        "Pass a probe script such as 'tracepoint:syscalls:sys_enter_* { @[probe] = count(); }'.",
      ],
    );
  }
}

/**
 * Run a bpftrace script attached to a live PID (`-p <pid>`) and wait for it to
 * exit. Used by the `native.bpftrace` capability; the caller is responsible for
 * bounding wall-clock time via `timeout`.
 */
export async function runBpftraceAttach(
  executable: string,
  pid: number,
  script: string,
  options: BpftraceRunOptions = {},
): Promise<CommandResult> {
  const runner = options.runner ?? new LocalCommandRunner();
  return runner.run(executable, ["-e", script, "-p", String(pid)], {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    rawArgs: true,
  });
}

/**
 * Run a bpftrace script for a bounded sampling window, then cancel it. Used by
 * the syscall tracer path where a duration (not a PID) defines the window.
 */
export async function runBpftraceSample(
  executable: string,
  script: string,
  options: BpftraceRunOptions & { durationMs?: number } = {},
): Promise<CommandResult> {
  const runner = options.runner ?? new LocalCommandRunner();
  const handle = await runner.runAsync(executable, ["-e", script], {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    rawArgs: true,
  });
  await new Promise((resolve) => setTimeout(resolve, options.durationMs ?? 5000));
  await handle.cancel();
  return handle.wait();
}
