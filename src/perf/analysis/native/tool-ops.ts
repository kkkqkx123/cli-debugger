/**
 * NativeProfiler collaborator: ToolOps
 */

import type { NativeContext } from "./context.js";
import { PerfError, PerfErrorCode } from "../../errors.js";
import { readArtifactText } from "../../store/artifacts.js";
import { resolveExecutable } from "../../runners/executable.js";
import {
  isBpftracePermissionError,
  resolveBpftraceExecutable,
} from "../../tools/bpftrace.js";
import type { CallProfile, PerfTarget } from "../../types/index.js";

export class ToolOps {
  constructor(private readonly ctx: NativeContext) {}

  async gprof(
    options: { binary?: string; file?: string; timeout?: number } = {},
  ): Promise<CallProfile> {
    const file = options.file;
    if (file === undefined || file.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "native.gprof requires --file",
        [
          "Pass a gmon.out file together with --binary,",
          "or an existing gprof flat-profile text report.",
        ],
      );
    }
    const { parseGprofFlat } = await import("../../parsers/native/gprof.js");
    const text = await readArtifactText(this.ctx.runner, file);
    if (/flat profile|granularity: accumulate/i.test(text)) {
      return parseGprofFlat(text, { file });
    }
    if (options.binary === undefined || options.binary.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "native.gprof needs --binary to run gprof against a gmon.out file",
        ["Pass the binary that produced gmon.out (compiled with -pg)."],
      );
    }
    const gprof = resolveExecutable("gprof", {
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
      ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
    });
    if (gprof === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'gprof' was not found",
        ["Install binutils (gprof) or import an existing flat-profile report."],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.ctx.runner ?? new LocalCommandRunner();
    const result = await runner.run(gprof, [options.binary, file], {
      timeout: this.ctx.timeoutFor(options.timeout),
      rawArgs: true,
    });
    if (result.exitCode !== 0) {
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `gprof failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
        ["Verify the binary and gmon.out were built with -pg."],
      );
    }
    return parseGprofFlat(result.stdout, { file });
  }

  /** Run a bpftrace one-liner against a target (high overhead, consent gated) */

  async bpftrace(
    target: PerfTarget,
    options: { script?: string; timeout?: number } = {},
  ): Promise<{ script: string; output: string }> {
    const script = options.script;
    if (script === undefined || script.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "native.bpftrace requires --script",
        [
          "Pass a bpftrace one-liner, e.g. 'BEGIN { printf(\"hi\\n\"); exit(); }'.",
        ],
      );
    }
    this.ctx.requireConsent("bpftrace");
    const executable = resolveBpftraceExecutable({
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
      ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
    });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        "Executable 'bpftrace' was not found",
        [
          "Install bpftrace (needs a BTF-enabled kernel).",
          "Use strace (syscall.summary) for lower-overhead tracing.",
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.ctx.runner ?? new LocalCommandRunner();
    const result = await runner.run(
      executable,
      ["-e", script, "-p", String(target.pid)],
      { timeout: this.ctx.timeoutFor(options.timeout), rawArgs: true },
    );
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split("\n").slice(0, 3).join(" ");
      const permission = isBpftracePermissionError(result.stderr);
      throw new PerfError(
        permission
          ? PerfErrorCode.PermissionDenied
          : PerfErrorCode.CommandFailed,
        `bpftrace failed${detail === "" ? "" : `: ${detail}`}`,
        permission
          ? [
              "Run as root or grant CAP_BPF and CAP_PERFMON.",
              "Verify the kernel supports BTF (CONFIG_DEBUG_INFO_BTF).",
            ]
          : ["Check the program syntax; bpftrace compiles at runtime."],
      );
    }
    return { script, output: result.stdout };
  }

  /** Run a BCC one-shot tool against a target (high overhead, consent gated) */

  async bccTool(
    target: PerfTarget,
    options: { tool?: string; args?: string[]; timeout?: number } = {},
  ): Promise<{ tool: string; output: string }> {
    const tool = options.tool;
    if (tool === undefined || tool.trim() === "") {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        "native.bcc requires --tool",
        [
          "Pass a BCC tool name, e.g. execsnoop or opensnoop.",
          "Discover installed tools under /usr/share/bcc/tools.",
        ],
      );
    }
    this.ctx.requireConsent(`bcc-${tool}`);
    const { resolveBccTool } = await import("../../tools/bcc.js");
    const executable = await resolveBccTool(tool, {
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
      ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
    });
    if (executable === undefined) {
      throw new PerfError(
        PerfErrorCode.ToolNotFound,
        `BCC tool '${tool}' was not found`,
        [
          "Install bcc (bpfcc-tools) and check /usr/share/bcc/tools.",
          "bpftrace (native.bpftrace) is an alternative for custom scripts.",
        ],
      );
    }
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.ctx.runner ?? new LocalCommandRunner();
    const args = options.args ?? (target.pid > 0 ? [String(target.pid)] : []);
    try {
      const result = await runner.run(executable, args, {
        timeout: this.ctx.timeoutFor(options.timeout),
        rawArgs: true,
      });
      return { tool, output: `${result.stdout}\n${result.stderr}`.trim() };
    } catch (error) {
      // BCC tools are Python scripts: execution may fail because the
      // interpreter is missing or the kernel lacks BPF support.
      if (error instanceof PerfError) {
        throw error;
      }
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `BCC tool '${tool}' failed to run: ${(error as Error).message}`,
        ["Check that python3 and bcc are installed on the target host."],
        { cause: error },
      );
    }
  }
}
