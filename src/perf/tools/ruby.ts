/**
 * Ruby profiling toolchain helpers
 *
 * rbspy mirrors py-spy: it attaches over ptrace and emits dumps or
 * speedscope recordings. stackprof, ruby-prof and memory_profiler wrap
 * the program launch and need no attach privileges.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveExecutable as resolveToolExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { PerfTarget } from "../types/index.js";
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

function resolveRubyExecutable(name: string, options: RubyToolOptions): string | undefined {
  return resolveToolExecutable(name, {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

function requireExecutable(name: string, options: RubyToolOptions): string {
  const executable = resolveRubyExecutable(name, options);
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
  if (resolveRubyExecutable("rbspy", options) === undefined) {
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
  let result = await runner.run(
    executable,
    ["snapshot", "--pid", String(pid)],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    },
  );
  // rbspy < 0.30 used "dump"; newer releases renamed it to "snapshot".
  if (
    result.exitCode !== 0 &&
    /unrecognized subcommand|unknown command|Usage: rbspy/i.test(result.stderr)
  ) {
    result = await runner.run(executable, ["dump", "--pid", String(pid)], {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
  }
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

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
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
  const dump = `${file}.dump`;
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(
    executable,
    ["run", `--mode=${mode}`, `--out=${dump}`, "--", ...command],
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
  // stackprof run writes a marshaled dump; render it as JSON for the parser.
  if (options.runner !== undefined) {
    const rendered = await runner.run(
      "sh",
      ["-c", `${shellQuote(executable)} ${shellQuote(dump)} --json > ${shellQuote(file)}`],
      {
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      },
    );
    if (rendered.exitCode !== 0) {
      const detail = rendered.stderr.trim().split("\n").slice(0, 5).join("\n");
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `stackprof JSON conversion failed${detail === "" ? "" : `: ${detail}`}`,
        ["Verify the stackprof dump file is readable."],
      );
    }
  } else {
    const rendered = await runner.run(executable, [dump, "--json"], {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    if (rendered.exitCode !== 0) {
      const detail = rendered.stderr.trim().split("\n").slice(0, 5).join("\n");
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `stackprof JSON conversion failed${detail === "" ? "" : `: ${detail}`}`,
        ["Verify the stackprof dump file is readable."],
      );
    }
    await fs.writeFile(file, rendered.stdout, "utf8");
    await fs.rm(dump, { force: true }).catch(() => undefined);
  }
  return { file };
}

/** Run a command under ruby-prof, optionally as callgrind */
export async function runRubyProf(
  command: string[],
  options: RubyToolOptions & {
    printer?: "call_tree" | "callgrind";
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
  const runner = options.runner ?? new LocalCommandRunner();
  const dir =
    options.runner === undefined
      ? await fs.mkdtemp(path.join(os.tmpdir(), "ruby-prof-"))
      : `/tmp/ruby-prof-${Date.now()}`;
  if (options.runner !== undefined) {
    await runner.run("sh", ["-c", `mkdir -p ${shellQuote(dir)}`]);
  }
  const result = await runner.run(
    executable,
    [`--printer=${options.printer ?? "call_tree"}`, `--file=${dir}`, ...command],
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
  let names: string[];
  if (options.runner === undefined) {
    names = await fs.readdir(dir);
  } else {
    const listing = await runner.run("sh", ["-c", `ls -1 ${shellQuote(dir)}`]);
    names = listing.stdout.split("\n").map((entry) => entry.trim()).filter((entry) => entry !== "");
  }
  const artifact = names.filter((name) => name.startsWith("callgrind.out")).sort()[0];
  if (artifact === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "ruby-prof produced no callgrind output",
      ["Check the ruby-prof version supports the requested printer."],
    );
  }
  const source = path.posix.join(dir, artifact);
  if (options.outputFile === undefined) {
    return { file: source };
  }
  if (options.runner === undefined) {
    await fs.copyFile(source, options.outputFile);
  } else {
    await runner.run("sh", [
      "-c",
      `cp ${shellQuote(source)} ${shellQuote(options.outputFile)}`,
    ]);
  }
  return { file: options.outputFile };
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
  const executable =
    resolveRubyExecutable("memory_profiler", options) ??
    resolveRubyExecutable("ruby-memory-profiler", options);
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'memory_profiler' was not found",
      [
        "Install it with 'gem install memory_profiler'.",
        'Set plugins.perf.toolPaths["memory_profiler"] explicitly.',
      ],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, ["run", "--", ...command], {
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
