/**
 * PHP profiling toolchain helpers
 *
 * phpspy attaches over ptrace and prints folded stacks. Xdebug,
 * php-spx and XHProf wrap the program launch and write profile files.
 * PHP-FPM masters are expanded to worker PIDs before sampling.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { resolveExecutable as resolveToolExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { PerfTarget } from "../types/index.js";
import { checkPtraceAttach } from "./ptrace.js";

/** Options for PHP tool resolution */
export interface PhpToolOptions {
  timeout?: number;
  toolPaths?: Record<string, string>;
  /** Command runner override for daemon / SSH execution */
  runner?: ExternalCommandRunner;
}

function resolvePhpExecutable(name: string, options: PhpToolOptions): string | undefined {
  return resolveToolExecutable(name, {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
}

function requireExecutable(name: string, options: PhpToolOptions): string {
  const executable = resolvePhpExecutable(name, options);
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      `Executable '${name}' was not found`,
      [
        `Install '${name}' and make sure it is on PATH.`,
        `Set plugins.perf.toolPaths["${name}"] explicitly.`,
        "Use the Xdebug profiler by wrapping the program launch instead.",
      ],
    );
  }
  return executable;
}

/** Fail when the target is not a PHP process */
export function ensurePhpTarget(target: PerfTarget): void {
  if (target.remote === true && target.pid === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "Remote PHP targets require execution through the daemon or SSH",
      [
        "Run the analysis through the daemon on the target host.",
        "Use the Xdebug profiler by wrapping the program launch instead.",
      ],
    );
  }
  if (
    target.runtime !== "php" &&
    target.runtime !== "unknown" &&
    target.runtime !== "native"
  ) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `Target ${target.pid} is not a PHP process (runtime: ${target.runtime})`,
      [
        "Pass --runtime php explicitly when the process name is ambiguous.",
        "Use the matching profiler for the target runtime.",
      ],
    );
  }
}

/** Check phpspy availability including ptrace permissions */
export async function checkPhpSpyAttach(
  options: PhpToolOptions = {},
): Promise<{ available: boolean; reason?: string; suggestions: string[] }> {
  if (resolvePhpExecutable("phpspy", options) === undefined) {
    return {
      available: false,
      reason: "Executable 'phpspy' was not found",
      suggestions: [
        "Install phpspy and make sure it is on PATH.",
        'Set plugins.perf.toolPaths["phpspy"] explicitly.',
        "Use the Xdebug profiler by wrapping the program launch instead.",
      ],
    };
  }
  const ptrace = await checkPtraceAttach({ tool: "phpspy" });
  if (!ptrace.available) {
    return {
      available: false,
      ...(ptrace.reason === undefined ? {} : { reason: ptrace.reason }),
      suggestions: ptrace.suggestions,
    };
  }
  return { available: true, suggestions: [] };
}

/** Expand a PHP-FPM master PID into worker PIDs */
export async function expandFpmWorkers(
  pid: number,
  options: PhpToolOptions = {},
): Promise<number[]> {
  const workers = new Set<number>();
  const taskRoot = `/proc/${pid}/task`;
  try {
    const tasks = await fs.readdir(taskRoot);
    for (const task of tasks) {
      try {
        const content = await fs.readFile(path.join(taskRoot, task, "children"), "utf8");
        for (const token of content.trim().split(/\s+/)) {
          const child = Number.parseInt(token, 10);
          if (!Number.isNaN(child) && child > 0) {
            workers.add(child);
          }
        }
      } catch {
        // Ignore unreadable task entries
      }
    }
  } catch {
    // No procfs: fall through to pgrep
  }

  if (workers.size === 0) {
    const pgrep = resolveToolExecutable("pgrep", {
      ...(options.runner === undefined ? {} : { runner: options.runner }),
    });
    if (pgrep !== undefined) {
      try {
        const result = await (options.runner ?? new LocalCommandRunner()).run(
          pgrep,
          ["-P", String(pid)],
          { timeout: 5000 },
        );
        for (const token of result.stdout.trim().split(/\s+/)) {
          const child = Number.parseInt(token, 10);
          if (!Number.isNaN(child) && child > 0) {
            workers.add(child);
          }
        }
      } catch {
        // Ignore pgrep failures
      }
    }
  }

  return workers.size === 0 ? [pid] : [...workers];
}

function phpSpyArgs(pid: number, options: PhpToolOptions & { durationMs?: number; rate?: number }): string[] {
  const args = ["-p", String(pid)];
  if (options.durationMs !== undefined) {
    args.push("-d", String(Math.max(1, Math.round(options.durationMs / 1000))));
  }
  if (options.rate !== undefined) {
    args.push("-r", String(options.rate));
  }
  return args;
}

/** Sample a PHP process with phpspy and return folded stacks */
export async function runPhpSpy(
  pid: number,
  options: PhpToolOptions & { durationMs?: number; rate?: number } = {},
): Promise<{ foldedStacks: string[] }> {
  const executable = requireExecutable("phpspy", options);
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, phpSpyArgs(pid, options), {
    timeout:
      (options.timeout === undefined ? 30_000 : options.timeout) +
      (options.durationMs ?? 0),
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    const permission = /permission|ptrace|denied|operation not permitted/i.test(
      `${result.stderr}\n${result.stdout}`,
    );
    throw new PerfError(
      permission ? PerfErrorCode.PermissionDenied : PerfErrorCode.AttachFailed,
      `phpspy failed${detail === "" ? "" : `: ${detail}`}`,
      permission
        ? [
            "Run with sudo or grant CAP_SYS_PTRACE to the phpspy process.",
            "In containers, ensure SYS_PTRACE and a shared PID namespace.",
            "Use the Xdebug profiler by wrapping the program launch instead.",
          ]
        : ["Verify the target PID and that it is a PHP-FPM worker."],
    );
  }
  return {
    foldedStacks: result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && line.includes(";")),
  };
}

/** Take a single phpspy snapshot */
export async function runPhpSpySnapshot(
  pid: number,
  options: PhpToolOptions = {},
): Promise<{ foldedStacks: string[] }> {
  return runPhpSpy(pid, options);
}

async function newestFile(
  dir: string,
  prefix: string,
): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return undefined;
  }
  const candidates = entries.filter((entry) => entry.startsWith(prefix));
  if (candidates.length === 0) {
    return undefined;
  }
  const stats = await Promise.all(
    candidates.map(async (entry) => {
      const file = path.join(dir, entry);
      const stat = await fs.stat(file).catch(() => undefined);
      return { file, mtime: stat?.mtimeMs ?? 0 };
    }),
  );
  stats.sort((a, b) => b.mtime - a.mtime);
  return stats[0]?.file;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Run a command with Xdebug profiling enabled and return the cachegrind file */
export async function runXdebug(
  command: string[],
  options: PhpToolOptions & { outputDir?: string } = {},
): Promise<{ file: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Xdebug profiling requires a command to wrap",
      ["Pass the PHP script and its arguments explicitly."],
    );
  }
  const executable = command[0];
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Xdebug profiling requires an executable",
      ["Pass a php binary explicitly."],
    );
  }
  const dir = options.outputDir ?? `/tmp/xdebug-${Date.now()}`;
  const runner = options.runner ?? new LocalCommandRunner();
  if (options.runner === undefined) {
    await fs.mkdir(dir, { recursive: true });
  } else {
    await runner.run("sh", ["-c", `mkdir -p ${shellQuote(dir)}`]);
  }
  const isPhp = /^php[\d.]*$/i.test(path.basename(executable));
  const args = isPhp
    ? ["-d", "xdebug.use_compression=0", ...command.slice(1)]
    : command.slice(1);
  const result = await runner.run(executable, args, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    env: {
      XDEBUG_MODE: "profile",
      XDEBUG_CONFIG: `output_dir=${dir} start_with_request=yes`,
    },
    rawArgs: true,
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `Xdebug run failed${detail === "" ? "" : `: ${detail}`}`,
      [
        "Enable xdebug.mode=profile and xdebug.output_dir.",
        "Xdebug profiling has high overhead; disable it in production.",
      ],
    );
  }
  let file: string | undefined;
  if (options.runner === undefined) {
    file = await newestFile(dir, "cachegrind.out");
  } else {
    const listing = await runner.run("sh", [
      "-c",
      `ls -1t ${shellQuote(dir)} | grep '^cachegrind.out' | head -1`,
    ]);
    const name = listing.stdout.trim();
    if (name !== "") {
      file = path.posix.join(dir, name);
    }
  }
  if (file === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Xdebug did not produce a cachegrind profile",
      [
        "Set xdebug.mode=profile and xdebug.output_dir.",
        "Check that xdebug.start_with_request is enabled.",
      ],
    );
  }
  if (!file.endsWith(".gz")) {
    return { file };
  }
  const plain = file.slice(0, -3);
  if (options.runner === undefined) {
    await fs.writeFile(plain, gunzipSync(await fs.readFile(file)));
  } else {
    await runner.run("sh", [
      "-c",
      `gunzip -c ${shellQuote(file)} > ${shellQuote(plain)}`,
    ]);
  }
  return { file: plain };
}

/** Run a command with Xdebug function tracing enabled and return the .xt file */
export async function runXdebugTrace(
  command: string[],
  options: PhpToolOptions & { outputDir?: string } = {},
): Promise<{ file: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Xdebug tracing requires a command to wrap",
      ["Pass the PHP script and its arguments explicitly."],
    );
  }
  const executable = command[0];
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Xdebug tracing requires an executable",
      ["Pass a php binary explicitly."],
    );
  }
  const dir = options.outputDir ?? `/tmp/xdebug-trace-${Date.now()}`;
  const runner = options.runner ?? new LocalCommandRunner();
  if (options.runner === undefined) {
    await fs.mkdir(dir, { recursive: true });
  } else {
    await runner.run("sh", ["-c", `mkdir -p ${shellQuote(dir)}`]);
  }
  const isPhp = /^php[\d.]*$/i.test(path.basename(executable));
  const args = isPhp
    ? ["-d", "xdebug.use_compression=0", ...command.slice(1)]
    : command.slice(1);
  const result = await runner.run(executable, args, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    env: {
      XDEBUG_MODE: "trace",
      XDEBUG_CONFIG:
        `output_dir=${dir} trace.output_name=trace.%p trace.use_compression=0 start_with_request=yes`,
    },
    rawArgs: true,
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `Xdebug trace run failed${detail === "" ? "" : `: ${detail}`}`,
      [
        "Enable xdebug.mode=trace and xdebug.output_dir.",
        "Xdebug tracing has high overhead; disable it in production.",
      ],
    );
  }
  let file: string | undefined;
  if (options.runner === undefined) {
    file = await newestFile(dir, "trace");
  } else {
    const listing = await runner.run("sh", [
      "-c",
      `ls -1t ${shellQuote(dir)} | grep '^trace' | head -1`,
    ]);
    const name = listing.stdout.trim();
    if (name !== "") {
      file = path.posix.join(dir, name);
    }
  }
  if (file === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Xdebug did not produce a trace file",
      [
        "Set xdebug.mode=trace and xdebug.output_dir.",
        "Check that xdebug.start_with_request is enabled.",
      ],
    );
  }
  return { file };
}

/** Run a command with php-spx enabled and return the data file */
export async function runPhpSpx(
  command: string[],
  options: PhpToolOptions & { outputDir?: string } = {},
): Promise<{ file: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "php-spx requires a command to wrap",
      ["Pass the PHP script and its arguments explicitly."],
    );
  }
  const dir = options.outputDir ?? `/tmp/spx-${Date.now()}`;
  await fs.mkdir(dir, { recursive: true });
  const executable = command[0];
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "php-spx requires an executable",
      ["Pass a php binary explicitly."],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, command.slice(1), {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    env: {
      SPX_ENABLED: "1",
      SPX_REPORT: "full",
      SPX_DATA_DIR: dir,
    },
    rawArgs: true,
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `php-spx run failed${detail === "" ? "" : `: ${detail}`}`,
      ["Install and enable the php-spx extension."],
    );
  }
  const file = (await newestFile(dir, "spx_")) ?? (await newestFile(dir, "spx"));
  if (file === undefined) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "php-spx did not produce a report",
      ["Set SPX_ENABLED=1 and SPX_DATA_DIR to a writable directory."],
    );
  }
  return { file };
}

/** Run a command with XHProf enabled and return the JSON file */
export async function runXhprof(
  command: string[],
  options: PhpToolOptions & { outputFile?: string } = {},
): Promise<{ file: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "XHProf requires a command to wrap",
      ["Pass the PHP script and its arguments explicitly."],
    );
  }
  const file = options.outputFile ?? `/tmp/xhprof-${Date.now()}.json`;
  const executable = command[0];
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "XHProf requires an executable",
      ["Pass a php binary explicitly."],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, command.slice(1), {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    env: {
      XHPROF_ENABLED: "1",
      XHPROF_OUTPUT: file,
    },
    rawArgs: true,
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `XHProf run failed${detail === "" ? "" : `: ${detail}`}`,
      ["Install the XHProf or Tideways extension."],
    );
  }
  return { file };
}
