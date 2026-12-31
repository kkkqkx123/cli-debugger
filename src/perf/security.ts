/**
 * Production safety gates — overhead levels and destructive consent
 *
 * Every profiling tool carries an overhead level (low / medium / high /
 * stw). High and STW tools need both allowDestructive configuration and
 * an explicit --yes style confirmation. CLI, SDK and daemon share these
 * checks so destructive gates cannot be bypassed in one entry point.
 */

import { PerfError, PerfErrorCode } from "./errors.js";
import type { PerfOverhead } from "./types/index.js";

/** Overhead level per tool family */
export const OVERHEAD_LEVELS: Record<string, PerfOverhead> = {
  jps: "low",
  jstat: "low",
  system: "low",
  "go-pprof": "low",
  jcmd: "medium",
  "py-spy": "medium",
  viztracer: "medium",
  perf: "medium",
  "async-profiler": "medium",
  "node-prof": "medium",
  "node-report": "medium",
  "go-trace": "medium",
  jstack: "high",
  jmap: "high",
  valgrind: "high",
  heaptrack: "high",
  strace: "high",
  ltrace: "high",
  "trace-cmd": "high",
  bpftrace: "high",
  jfr: "low",
  "jmx-jfr-streaming": "low",
  dump: "stw",
  massif: "high",
  helgrind: "high",
  cachegrind: "high",
  "pprof-rs": "low",
  "dotnet-monitor": "low",
  "dotnet-trace": "low",
  "dotnet-counters": "low",
  cargo: "medium",
  "cargo-flamegraph": "medium",
  rbspy: "medium",
  stackprof: "medium",
  "ruby-prof": "medium",
  "memory-profiler": "medium",
  memory_profiler: "medium",
  phpspy: "medium",
  "php-spx": "medium",
  xhprof: "medium",
  "dotnet-dump": "high",
  "dotnet-gcdump": "high",
  xdebug: "high",
  memray: "medium",
  jmh: "medium",
  gprof: "low",
  "eu-stack": "low",
  pstack: "low",
  addr2line: "low",
  "llvm-symbolizer": "low",
  "eu-addr2line": "low",
  "debuginfod-find": "low",
};

/** Overhead level lookup with a safe default */
export function overheadFor(tool: string): PerfOverhead {
  return OVERHEAD_LEVELS[tool] ?? "medium";
}

/** Whether the tool needs destructive consent */
export function requiresDestructiveConsent(tool: string): boolean {
  const level = overheadFor(tool);
  return level === "high" || level === "stw";
}

/** Options for destructive gate checks */
export interface ConsentOptions {
  allowDestructive?: boolean;
  confirmed?: boolean;
  tool?: string;
}

/**
 * Enforce the double gate for high / STW tools.
 * Throws PermissionDenied unless both allowDestructive and confirmed hold.
 */
export function requireDestructiveConsent(options: ConsentOptions = {}): void {
  if (!requiresDestructiveConsent(options.tool ?? "")) {
    return;
  }
  if (options.allowDestructive !== true) {
    throw new PerfError(
      PerfErrorCode.PermissionDenied,
      `Tool '${options.tool ?? "unknown"}' may pause the target and requires allowDestructive`,
      [
        "Set plugins.perf.allowDestructive to true and confirm the pause is acceptable.",
        "Prefer a low-overhead sampler (jstat, pprof, CDP) for production.",
      ],
    );
  }
  if (options.confirmed !== true) {
    throw new PerfError(
      PerfErrorCode.PermissionDenied,
      `Tool '${options.tool ?? "unknown"}' requires explicit confirmation`,
      ["Pass --yes to confirm the production impact."],
    );
  }
}

/** Sanitize argument lists for audit logging (drop values after = for secrets) */
export function sanitizeArgs(args: string[]): string[] {
  const redacted: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (/password|secret|token|credential/i.test(arg)) {
      redacted.push("[redacted]");
      // The secret value follows a separate flag (e.g. --password <value>);
      // JMX helpers receive secrets through the environment instead, so a
      // following non-flag token is also treated as sensitive here.
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        redacted.push("[redacted]");
        index += 1;
      }
      continue;
    }
    redacted.push(arg.length > 200 ? `${arg.slice(0, 200)}...` : arg);
  }
  return redacted;
}

/** Environment variable names carrying JMX credentials (never config files) */
export const JMX_USER_ENV = "DEBUGGER_PERF_JMX_USER";
export const JMX_PASSWORD_ENV = "DEBUGGER_PERF_JMX_PASSWORD";

/** Read JMX credentials from explicit options or the environment */
export function readJmxCredentials(options: { user?: string; password?: string } = {}): {
  user?: string;
  password?: string;
} {
  const user =
    options.user ??
    process.env[JMX_USER_ENV] ??
    undefined;
  const password =
    options.password ??
    process.env[JMX_PASSWORD_ENV] ??
    undefined;
  return {
    ...(user === undefined || user === "" ? {} : { user }),
    ...(password === undefined || password === "" ? {} : { password }),
  };
}

/** Assert that no log line or report snapshot leaks a credential */
export function assertNoCredentialLeak(
  text: string,
  credentials: { user?: string; password?: string },
): void {
  const secrets = [credentials.user, credentials.password].filter(
    (entry): entry is string => entry !== undefined && entry !== "",
  );
  for (const secret of secrets) {
    if (text.includes(secret)) {
      throw new PerfError(
        PerfErrorCode.PermissionDenied,
        "JMX credential would leak into logs or reports",
        ["Pass credentials only through the environment or CLI flags.", "Check sanitizeArgs and redactValue coverage."],
      );
    }
  }
}

/** Audit record for one tool execution */
export interface PerfAuditRecord {
  tool: string;
  args: string[];
  pid?: number;
  durationMs: number;
  exitCode: number;
  overheadLevel: PerfOverhead;
}

/** Build an audit record (callers decide the sink) */
export function auditRecord(
  tool: string,
  args: string[],
  result: { durationMs: number; exitCode: number },
  pid?: number,
): PerfAuditRecord {
  return {
    tool,
    args: sanitizeArgs(args),
    ...(pid === undefined ? {} : { pid }),
    durationMs: result.durationMs,
    exitCode: result.exitCode,
    overheadLevel: overheadFor(tool),
  };
}
