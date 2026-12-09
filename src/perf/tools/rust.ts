/**
 * Rust profiling toolchain helpers
 *
 * pprof-rs exposes the same HTTP endpoints as Go net/http/pprof, so the
 * fetch and parse path is reused. cargo flamegraph covers CPU flame graphs
 * through perf, criterion reads benchmark estimates and DHAT captures
 * allocation traces from a wrapped launch.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveExecutable } from "../runners/executable.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { CommandResult, PerfTarget } from "../types/index.js";
import { probePprofEndpoint } from "./go-pprof.js";

/** Options for Rust tool resolution */
export interface RustToolOptions {
  timeout?: number;
  toolPaths?: Record<string, string>;
  /** Command runner override for daemon / SSH execution */
  runner?: ExternalCommandRunner;
}

/** A discovered criterion estimates file */
export interface CriterionFile {
  name: string;
  file: string;
}

/** Fail when the target cannot provide Rust profile data */
export function ensureRustTarget(target: PerfTarget): void {
  if (target.remote === true && target.pid === 0 && target.pprofEndpoint === undefined) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "Remote Rust targets require a pprof HTTP endpoint",
      [
        "Pass --endpoint http://host:port/debug/pprof/ explicitly.",
        "Expose pprof::ProfilerGuard through an HTTP handler in the target.",
      ],
    );
  }
  if (
    target.runtime !== "rust" &&
    target.runtime !== "native" &&
    target.runtime !== "unknown" &&
    target.pprofEndpoint === undefined
  ) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `Target ${target.pid} is not a Rust process (runtime: ${target.runtime})`,
      [
        "Pass --runtime rust explicitly; compiled binaries cannot be detected from their name.",
        "Use the matching profiler for the target runtime.",
      ],
    );
  }
}

/** Probe a Rust pprof-rs endpoint */
export async function probeRustPprof(
  endpoint: string,
  timeoutMs = 5000,
): Promise<boolean> {
  return probePprofEndpoint(endpoint, timeoutMs);
}

function ensureExecutable(name: string, options: RustToolOptions): string {
  const executable = resolveExecutable(name, {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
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

/** Run `cargo flamegraph --pid <pid>` against a live process */
export async function runCargoFlamegraph(
  pid: number,
  options: RustToolOptions & { outputFile?: string; durationMs?: number } = {},
): Promise<{ file: string }> {
  const executable = ensureExecutable("cargo", options);
  const file = options.outputFile ?? "flamegraph.svg";
  const args = ["flamegraph", "--pid", String(pid), "--output", file];
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, args, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    rawArgs: true,
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    const permission = /perf_event_paranoid|permission|operation not permitted|CAP_PERFMON/i.test(
      `${result.stderr}\n${result.stdout}`,
    );
    throw new PerfError(
      permission ? PerfErrorCode.PermissionDenied : PerfErrorCode.CommandFailed,
      `cargo flamegraph failed${detail === "" ? "" : `: ${detail}`}`,
      permission
        ? [
            "Check kernel.perf_event_paranoid and grant CAP_PERFMON.",
            "In containers, add the SYS_ADMIN or PERFMON capability.",
            "Use the pprof-rs HTTP endpoint for CPU profiles instead.",
          ]
        : ["Verify the target PID exists and the project builds successfully."],
    );
  }
  return { file };
}

/** Run `cargo bench --no-fail-fast` and return the raw result */
export async function runCriterionBench(
  cwd: string,
  options: RustToolOptions = {},
): Promise<CommandResult> {
  const executable = ensureExecutable("cargo", options);
  const runner = options.runner ?? new LocalCommandRunner();
  return runner.run(executable, ["bench", "--no-fail-fast"], {
    cwd,
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    rawArgs: true,
  });
}

/** Run a command under `valgrind --tool=dhat` and return the output file */
export async function runDhat(
  command: string[],
  options: RustToolOptions & { outputFile?: string } = {},
): Promise<{ file: string }> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "DHAT requires a command to wrap",
      ["Pass the Rust binary and its arguments explicitly."],
    );
  }
  const executable = ensureExecutable("valgrind", options);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhat-"));
  const file = options.outputFile ?? path.join(dir, "dhat.out.json");
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(
    executable,
    ["--tool=dhat", `--dhat-out-file=${file}`, ...command],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      rawArgs: true,
    },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split("\n").slice(0, 5).join("\n");
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `DHAT run failed${detail === "" ? "" : `: ${detail}`}`,
      ["Verify the wrapped binary runs standalone first."],
    );
  }
  return { file };
}

/** Recursively collect estimates.json files under target/criterion */
export async function scanCriterionFiles(cwd: string): Promise<CriterionFile[]> {
  const root = path.join(cwd, "target", "criterion");
  const collected: CriterionFile[] = [];

  async function walk(dir: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.name === "estimates.json") {
        const name = path
          .relative(root, path.dirname(full))
          .split(path.sep)
          .filter((part) => part !== "" && part !== "new" && part !== "base")
          .join("/");
        collected.push({ name, file: full });
      }
    }
  }

  await walk(root);
  return collected;
}
