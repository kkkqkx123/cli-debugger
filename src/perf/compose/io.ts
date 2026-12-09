/**
 * ioProfile composition — process IOprofile
 *
 * Combines /proc/<pid>/io byte deltas with strace syscall breakdowns
 * and flags IO-bound workloads.
 */

import type { PerfComposeDeps } from "./deps.js";
import type { Finding, IoProfileResult, PerfTarget } from "../types/index.js";

/** Options for ioProfile */
export interface IoProfileComposeOptions {
  durationMs?: number;
  includeSyscalls?: boolean;
  top?: number;
}

/** Process IOprofile with syscall breakdown */
export async function ioProfile(
  target: PerfTarget,
  options: IoProfileComposeOptions = {},
  deps: PerfComposeDeps = {},
): Promise<IoProfileResult> {
  const config = deps.config ?? {};
  const runner = deps.runner;
  const { SystemProbe } = await import("../analysis/system.js");
  const probe = new SystemProbe({ config, ...(runner === undefined ? {} : { runner }) });
  const profile = await probe.io(target, {
    durationMs: options.durationMs ?? 5000,
    includeSyscalls: options.includeSyscalls ?? true,
    top: options.top ?? 20,
  });
  let system;
  try {
    system = await probe.system();
  } catch {
    system = undefined;
  }
  const findings: Finding[] = [];
  const ioCalls = profile.syscallBreakdown
    .filter((entry) => /read|write|recv|send|pread|pwrite|fsync/i.test(entry.name))
    .reduce((sum, entry) => sum + entry.totalMs, 0);
  if (profile.durationMs > 0 && ioCalls / profile.durationMs > 0.3) {
    findings.push({
      severity: "warning",
      code: "IO_WAIT_HIGH",
      message: `IO syscalls consume ${(ioCalls / profile.durationMs * 100).toFixed(1)}% of the window`,
    });
  }
  return {
    profile,
    ...(system === undefined ? {} : { system }),
    findings,
  };
}
