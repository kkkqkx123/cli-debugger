/**
 * NativeProfiler collaborator: StackOps
 */

import type { NativeContext } from "./context.js";
import { PerfError, PerfErrorCode } from "../../errors.js";
import { resolveExecutable } from "../../runners/executable.js";
import { parseNativeStackDump } from "../../parsers/native/stack-dump.js";
import type { PerfTarget, ThreadDump } from "../../types/index.js";

export class StackOps {
  constructor(private readonly ctx: NativeContext) {}

  async gdbStack(
    target: PerfTarget,
    options: { timeout?: number } = {},
  ): Promise<string[]> {
    const { PerfError, PerfErrorCode } = await import("../../errors.js");
    if (!Number.isInteger(target.pid) || target.pid <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid PID for gdb stack capture: '${target.pid}'`,
        ["Pass the numeric PID of a running process."],
      );
    }
    const gdb = resolveExecutable("gdb", {
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
      ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
    });
    if (gdb === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'gdb' was not found",
        [
          "Install gdb to capture stacks without a debug session.",
          "Use eu-stack or pstack as alternatives.",
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const result = await new LocalCommandRunner().run(
      gdb,
      ["-p", String(target.pid), "-batch", "-ex", "thread apply all bt"],
      { timeout: this.ctx.timeoutFor(options.timeout), rawArgs: true },
    );
    const combined = `${result.stdout}\n${result.stderr}`;
    if (
      /operation not permitted|ptrace|yama|cap_sys_ptrace|cannot attach|can't attach|not allowed to (trace|attach)/i.test(
        combined,
      )
    ) {
      throw new PerfError(
        PerfErrorCode.PermissionDenied,
        `gdb cannot attach to PID ${target.pid}: ptrace is restricted`,
        [
          "Attach as an ancestor of the target or with CAP_SYS_PTRACE.",
          "Ask an administrator to lower kernel.yama.ptrace_scope.",
          "Use lldb launch mode so the target starts as a traced child.",
        ],
      );
    }
    if (
      /no such process|not exist|invalid pid|couldn't find|no thread|no stack/i.test(
        combined,
      )
    ) {
      throw new PerfError(
        PerfErrorCode.InvalidTarget,
        `gdb found no live process for PID ${target.pid}`,
        ["Verify the PID is still running and visible to the current user."],
      );
    }
    if (result.exitCode !== 0) {
      const detail = combined.trim().split("\n").slice(-3).join(" ");
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `gdb stack capture failed for PID ${target.pid}${detail === "" ? "" : `: ${detail}`}`,
        ["Verify gdb can attach to the target process."],
      );
    }
    return combined
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("#") || line.startsWith("Thread"));
  }

  /** Symbolize addresses with addr2line against a binary with debug info */

  async euStack(
    target: PerfTarget,
    options: { timeout?: number } = {},
  ): Promise<ThreadDump> {
    const executable = resolveExecutable("eu-stack", {
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
      ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
    });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'eu-stack' was not found",
        [
          "Install elfutils (eu-stack) or use pstack / native.gdbstack.",
          'Set plugins.perf.toolPaths["eu-stack"] explicitly.',
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.ctx.runner ?? new LocalCommandRunner();
    const result = await runner.run(executable, ["-p", String(target.pid)], {
      timeout: this.ctx.timeoutFor(options.timeout),
      rawArgs: true,
    });
    return parseNativeStackDump(`${result.stdout}\n${result.stderr}`, {
      tool: "eu-stack",
    });
  }

  /** Live stack dump via pstack, falling back to gstack */

  async pstack(
    target: PerfTarget,
    options: { timeout?: number } = {},
  ): Promise<ThreadDump> {
    const toolPaths =
      this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() };
    const runnerOverride =
      this.ctx.runner === undefined ? {} : { runner: this.ctx.runner };
    const executable =
      resolveExecutable("pstack", { ...toolPaths, ...runnerOverride }) ??
      resolveExecutable("gstack", { ...toolPaths, ...runnerOverride });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'pstack' (or gstack) was not found",
        [
          "Install pstack or gdb (provides gstack).",
          "eu-stack from elfutils is an alternative.",
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.ctx.runner ?? new LocalCommandRunner();
    const result = await runner.run(executable, [String(target.pid)], {
      timeout: this.ctx.timeoutFor(options.timeout),
      rawArgs: true,
    });
    return parseNativeStackDump(`${result.stdout}\n${result.stderr}`, {
      tool: "pstack",
    });
  }

  /**
   * gprof flat-profile analysis. Accepts an existing gprof text report
   * or a gmon.out file plus the profiled binary to run gprof against.
   */
}
