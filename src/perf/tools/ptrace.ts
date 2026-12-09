/**
 * Shared ptrace attach capability probe
 *
 * py-spy, rbspy and phpspy all attach with ptrace. This helper reads the
 * Yama ptrace_scope level and turns restricted environments into a guided
 * capability result instead of an opaque attach failure.
 */

import { readPtraceScope } from "./proc.js";

/** Options for ptrace probing */
export interface PtraceProbeOptions {
  /** Tool name used in messages */
  tool?: string;
  /** Injectable scope reader for tests */
  readScope?: () => Promise<number | undefined>;
}

/** Result of a ptrace capability probe */
export interface PtraceCapability {
  available: boolean;
  scope?: number;
  reason?: string;
  suggestions: string[];
}

/** Check whether ptrace attach is permitted for the current process */
export async function checkPtraceAttach(
  options: PtraceProbeOptions = {},
): Promise<PtraceCapability> {
  const readScope = options.readScope ?? readPtraceScope;
  const scope = await readScope();
  const tool = options.tool ?? "attach sampler";
  // Yama scope 1 already denies attach to non-descendant targets: the
  // tracer process must be an ancestor of the target. A spawned tracer is
  // only ever a sibling of an arbitrary PID, so scope 1 is restricted for
  // the same reason as scope 2+, with descendants as the sole exception.
  if (scope !== undefined && scope >= 1) {
    const descendantOnly = scope === 1;
    return {
      available: false,
      scope,
      reason: descendantOnly
        ? `ptrace_scope is 1, ${tool} attach works only for descendant targets`
        : `ptrace_scope is ${scope}, ${tool} attach is restricted`,
      suggestions: [
        `Run with sudo or grant CAP_SYS_PTRACE to the ${tool} process.`,
        "Attach only to processes it launched (the profiler must be an ancestor of the target).",
        "Use a launch-wrapped profiler instead of attach sampling.",
      ],
    };
  }
  return {
    available: true,
    ...(scope === undefined ? {} : { scope }),
    suggestions: [],
  };
}
