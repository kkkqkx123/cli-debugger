/**
 * Ruby profiling toolchain helpers
 *
 * rbspy mirrors py-spy: it attaches over ptrace and emits dumps or
 * speedscope recordings. stackprof, ruby-prof and memory_profiler wrap
 * the program launch and need no attach privileges.
 */

import { findExecutable } from "../capability.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runner.js";
import type { ExternalCommandRunner } from "../runner.js";
import type { PerfTarget } from "../types.js";
import { checkPtraceAttach } from "./ptrace.js";

/** Options for Ruby tool resolution */
export interface RubyToolOptions {
  timeout?: number;
  toolPaths?: Record<string, string>;
  /** Command runner override for daemon / SSH execution */
  runner?: ExternalCommandRunner;
}

/** Fail when the target is not a Ruby process */
export function ensureRubyTarget(target: PerfTarget): void {
  if (target.remote === true && target.pid === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "Remote Ruby targets require execution through the daemon or SSH",
      [
        "Run the analysis through the daemon on the target host.",
        "Use stackprof by wrapping the program launch instead.",
      ],
    );
  }
  if (
    target.runtime !== "ruby" &&
    target.runtime !== "unknown" &&
    target.runtime !== "native"
  ) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `Target ${target.pid} is not a Ruby process (runtime: ${target.runtime})`,
      [
        "Pass --runtime ruby explicitly when the process name is ambiguous.",
        "Use the matching profiler for the target runtime.",
      ],
    );
  }
}

function resolveExecutable(name: string, options: RubyToolOptions): string | undefined {
  return findExecutable(name, {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
  });
}

function requireExecutable(name: string, options: RubyToolOptions): string {
  const executable = resolveExecutable(name, options);
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      `Executable '${name}' was not found`,
      [
        `Install it (gem install ${name}) and make sure it is on PATH.`,
        `Set plugins.perf.toolPaths["${name}"] explicitly.`,
        "Use stackprof by wrapping the program launch if attach is unavailable.",
      ],
    );
  }
  return executable;
}

function attachError(tool: string, detail: string, permission: boolean): PerfError {
  return new PerfError(
    permission ? PerfErrorCode.PermissionDenied : PerfErrorCode.AttachFailed,
    `${tool} failed${detail === "" ? "" : `: ${detail}`}`,
    permission
      ? [
          "Run with sudo or grant CAP_SYS_PTRACE to the profiler process.",
          "In containers, ensure SYS_PTRACE and a shared PID namespace.",
          "Use stackprof or ruby-prof by wrapping the program launch instead.",
        ]
      : [
          "Verify the target process is still running.",
          "Check that the PID belongs to a Ruby interpreter.",
        ],
  );
}

/** Check rbspy availability including ptrace permissions */
export async function checkRbSpyAttach(
  options: RubyToolOptions = {},
): Promise<{ available: boolean; reason?: string; suggestions: string[] }> {
  if (resolveExecutable("rbspy", options) === undefined) {
    return {
      available: false,
      reason: "Executable 'rbspy' was not found",
      suggestions: [
        "Install rbspy and make sure it is on PATH.",
        'Set plugins.perf.toolPaths["rbspy"] explicitly.',
        "Use stackprof by wrapping the program launch instead.",
      ],
    };
  }
  const ptrace = await checkPtraceAttach({ tool: "rbspy" });
  if (!ptrace.available) {
    return {
      available: false,
      ...(ptrace.reason === undefined ? {} : { reason: ptrace.reason }),
      suggestions: ptrace.suggestions,
    };
  }
  return { available: true, suggestions: [] };
}

/** Dump Ruby stacks with rbspy */
export async function runRbSpyDump(
  pid: number,
  options: RubyToolOptions = {},
): Promise<{ stdout: string }> {
  const executable = requireExecutable("rbspy", options);
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(
    executable,
    ["dump", "--pid", String(pid)],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    const permission = /permission|ptrace|denied|operation not permitted/i.test(
      `${result.stderr}\n${result.stdout}`,
    );
    throw attachError("rbspy", detail, permission);
  }
  return { stdout: result.stdout };
}

/** Record a speedscope profile with rbspy */
export async function runRbSpyRecord(
  pid: number,
  options: RubyToolOptions & { durationMs?: number; outputFile?: string } = {},
): Promise<{ file: string }> {
  const executable = requireExecutable("rbspy", options);
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 8000) / 1000));
  const file = options.outputFile ?? `/tmp/rbspy-${pid}-${Date.now()}.speedscope.json`;
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(
    executable,
    [
      "record",
      "--pid",
      String(pid),
      "--duration",
      String(durationSecs),
      "--format",
      "speedscope",
      "--file",
      file,
    ],
    {
      timeout:
        (options.timeout === undefined ? 30_000 : options.timeout) +
        durationSecs * 1000,
    },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    const permission = /permission|ptrace|denied|operation not permitted/i.test(
      `${result.stderr}\n${result.stdout}`,
    );
    throw attachError("rbspy", detail, permission);
  }
  return { file };
}

/** Run a command under stackprof */
export async function runStackProf(
  command: string[],
  options: RubyToolOptions & {
    mode?: "cpu" | "wall" | "object";
    outputFile?: string;
  } = {},
): Promise<{ file: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "stackprof requires a command to wrap",
      ["Pass the Ruby script and its arguments explicitly."],
    );
  }
  const executable = requireExecutable("stackprof", options);
  const mode = options.mode ?? "cpu";
  const file = options.outputFile ?? `/tmp/stackprof-${Date.now()}.json`;
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(
    executable,
    [`--${mode}`, "--out", file, "--", ...command],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `stackprof failed${detail === "" ? "" : `: ${detail}`}`,
      ["Verify the wrapped script runs standalone first."],
    );
  }
  return { file };
}

/** Run a command under ruby-prof, optionally as callgrind */
export async function runRubyProf(
  command: string[],
  options: RubyToolOptions & {
    printer?: "callgrind";
    outputFile?: string;
  } = {},
): Promise<{ file: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "ruby-prof requires a command to wrap",
      ["Pass the Ruby script and its arguments explicitly."],
    );
  }
  const executable = requireExecutable("ruby-prof", options);
  const file = options.outputFile ?? `/tmp/ruby-prof-${Date.now()}.callgrind`;
  const printer = options.printer ?? "callgrind";
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(
    executable,
    [`--printer=${printer}`, `--file=${file}`, ...command],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `ruby-prof failed${detail === "" ? "" : `: ${detail}`}`,
      ["Verify the wrapped script runs standalone first."],
    );
  }
  return { file };
}

/** Run a command under memory_profiler */
export async function runMemoryProfiler(
  command: string[],
  options: RubyToolOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "memory_profiler requires a command to wrap",
      ["Pass the Ruby script and its arguments explicitly."],
    );
  }
  const executable = requireExecutable("memory_profiler", options);
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, command, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    rawArgs: true,
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `memory_profiler failed${detail === "" ? "" : `: ${detail}`}`,
      ["Verify the wrapped script runs standalone first."],
    );
  }
  return { stdout: result.stdout, stderr: result.stderr };
}
