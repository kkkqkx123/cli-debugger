/**
 * Syscall tracing helpers (strace / ltrace / bpftrace / bcc)
 *
 * strace and ltrace attach to a live PID with `-c -p` summaries.
 * bpftrace runs user-supplied scripts with explicit rawArgs (still spawn,
 * never a shell) so scripts containing spaces or semicolons are allowed.
 */

import { resolveExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { CommandResult } from "../types/index.js";

/**
 * Fail fast when a tracer cannot attach instead of letting the caller
 * misreport the empty output as a parse error. ptrace denials (Yama
 * scope, missing capabilities) and dead PIDs get their own codes so
 * callers can distinguish environment restrictions from tool bugs.
 */
function throwOnAttachDenial(tool: string, pid: number, combined: string): void {
  if (
    /operation not permitted|ptrace\(|ptrace_scope|cannot attach|can't attach|not allowed to (trace|attach)|cap_sys_ptrace|no permission|permission denied/i.test(
      combined,
    )
  ) {
    throw new PerfError(
      PerfErrorCode.PermissionDenied,
      `${tool} cannot attach to PID ${pid}: ptrace is restricted`,
      [
        "Attach as an ancestor of the target or with CAP_SYS_PTRACE.",
        "Ask an administrator to lower kernel.yama.ptrace_scope.",
        "Use wrap-mode profilers (cachegrind, helgrind, py-spy record) that need no attach.",
      ],
    );
  }
  if (/no such process|no such pid|invalid process|does not exist/i.test(combined)) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `${tool} found no live process for PID ${pid}`,
      ["Verify the PID is still running and visible to the current user."],
    );
  }
}

/** Options for syscall tracer invocations */
export interface RunSyscallOptions {
  timeout?: number;
  maxOutputBytes?: number;
  toolPaths?: Record<string, string>;
  followFork?: boolean;
  runner?: ExternalCommandRunner;
}

/** Locate a syscall tracing executable */
export function resolveSyscallExecutable(
  name: string,
  options: RunSyscallOptions = {},
): string | undefined {
  return resolveExecutable(name, {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

function ensure(name: string, options: RunSyscallOptions): string {
  const executable = resolveSyscallExecutable(name, options);
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      `Executable '${name}' was not found`,
      [
        `Install '${name}' and make sure it is on PATH.`,
        `Set plugins.perf.toolPaths["${name}"] explicitly.`,
      ],
    );
  }
  return executable;
}

/** Run `strace -c -p <pid>` for one window and return raw output */
export async function runStraceSummary(
  pid: number,
  options: RunSyscallOptions & { durationMs?: number } = {},
): Promise<CommandResult> {
  const executable = ensure("strace", options);
  const runner = options.runner ?? new LocalCommandRunner();
  const startedAt = Date.now();
  const handle = await runner.runAsync(
    executable,
    [
      "-c",
      "-p",
      String(pid),
      ...(options.followFork === true ? ["-f"] : []),
    ],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: options.maxOutputBytes }),
    },
  );
  const durationMs = options.durationMs ?? 5000;
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  await handle.cancel();
  const result = await handle.wait();
  throwOnAttachDenial("strace", pid, `${result.stdout}\n${result.stderr}`);
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: Date.now() - startedAt,
    ...(result.truncated === true ? { truncated: true as const } : {}),
  };
}

/** Run `ltrace -c -p <pid>` for one window and return raw output */
export async function runLtraceSummary(
  pid: number,
  options: RunSyscallOptions & { durationMs?: number } = {},
): Promise<CommandResult> {
  const executable = ensure("ltrace", options);
  const runner = options.runner ?? new LocalCommandRunner();
  const startedAt = Date.now();
  const handle = await runner.runAsync(
    executable,
    ["-c", "-p", String(pid)],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: options.maxOutputBytes }),
    },
  );
  await new Promise((resolve) => setTimeout(resolve, options.durationMs ?? 5000));
  await handle.cancel();
  const result = await handle.wait();
  throwOnAttachDenial("ltrace", pid, `${result.stdout}\n${result.stderr}`);
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: Date.now() - startedAt,
    ...(result.truncated === true ? { truncated: true as const } : {}),
  };
}

/**
 * Run a bcc tool (e.g. offcputime, biolatency, profile) and return output.
 * bcc tools accept argv-style flags, so plain spawn args are sufficient.
 */
export async function runBcc(
  tool: string,
  args: string[],
  options: RunSyscallOptions & { durationMs?: number } = {},
): Promise<string> {
  if (tool.trim() === "" || tool.includes("/") || tool.includes("..")) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid bcc tool name: '${tool}'`,
      ["Use a bare bcc tool name such as offcputime or biolatency."],
    );
  }
  const executable = ensure(`bcc-${tool}`, options);
  const runner = options.runner ?? new LocalCommandRunner();
  const handle = await runner.runAsync(executable, args, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    rawArgs: true,
  });
  await new Promise((resolve) => setTimeout(resolve, options.durationMs ?? 5000));
  await handle.cancel();
  const result = await handle.wait();
  return result.stdout.trim() === "" ? result.stderr : result.stdout;
}

/** Run a bpftrace script (`-e <script>`) with rawArgs and no shell */
export async function runBpftrace(
  script: string,
  options: RunSyscallOptions & { durationMs?: number } = {},
): Promise<string> {
  if (script.trim() === "") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "bpftrace script cannot be empty",
      ["Pass a probe script such as 'tracepoint:syscalls:sys_enter_* { @[probe] = count(); }'."],
    );
  }
  const executable = ensure("bpftrace", options);
  const runner = options.runner ?? new LocalCommandRunner();
  const startedAt = Date.now();
  const handle = await runner.runAsync(executable, ["-e", script], {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    rawArgs: true,
  });
  await new Promise((resolve) => setTimeout(resolve, options.durationMs ?? 5000));
  await handle.cancel();
  const result = await handle.wait();
  void startedAt;
  if (result.stdout.trim() === "" && result.stderr.trim() !== "") {
    return result.stderr;
  }
  return result.stdout;
}
