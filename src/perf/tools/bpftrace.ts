/**
 * bpftrace helpers
 *
 * Single source for resolving the `bpftrace` executable and classifying its
 * failure output. Both the capability path (`native.bpftrace`) and the syscall
 * tracer path share this module so resolution and error classification do not
 * drift between the two call sites.
 */

import { resolveExecutable } from "../runners/executable.js";
import type { ExternalCommandRunner } from "../runners/runner.js";

/** Options for resolving the bpftrace executable */
export interface BpftraceResolveOptions {
  toolPaths?: Record<string, string>;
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
