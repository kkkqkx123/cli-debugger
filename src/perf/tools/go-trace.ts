/**
 * Go execution-trace helpers (runtime/trace + fgprof + bench profiles)
 *
 * Traces are fetched over HTTP from /debug/pprof/trace, mirroring the
 * pprof profile flow: no local privileges, remote-friendly. Bench profile
 * flags wrap `go test` execution for -cpuprofile / -memprofile output.
 */

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PerfError, PerfErrorCode, isPerfError } from "../errors.js";
import { fetchPprofProfile } from "./go-pprof.js";
import type { PerfTarget } from "../types/index.js";

/** Options for Go trace operations */
export interface RunGoTraceOptions {
  timeout?: number;
  maxOutputBytes?: number;
  endpoint?: string;
  outputDir?: string;
  outputFile?: string;
}

/** Fetch /debug/pprof/trace?seconds=N into a trace file */
export async function fetchGoTrace(
  endpoint: string,
  options: RunGoTraceOptions & { durationMs?: number } = {},
): Promise<{ file: string; bytes: number }> {
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const base = endpoint.endsWith("/") ? endpoint : `${endpoint}/`;
  return fetchPprofProfile(base, `trace?seconds=${durationSecs}`, {
    ...(options.timeout === undefined
      ? { timeout: (durationSecs + 30) * 1000 }
      : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
  });
}

/**
 * Fetch fgprof folded stacks when the target enables it
 *
 * Requests `format=folded` text directly: sample counts render as
 * `outer;...;sampled count` lines, so no local pprof rendering is needed.
 * Counts stay raw here; scaling to wall time happens in the parser.
 *
 * fgprof is served at `/debug/fgprof`, a sibling of the pprof endpoint
 * rather than a profile beneath it, so the pprof suffix is swapped out
 * instead of appending to it.
 */
export async function fetchFgprof(
  endpoint: string,
  options: RunGoTraceOptions & { durationMs?: number } = {},
): Promise<{ file: string; bytes: number }> {
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const root = endpoint.replace(/\/debug\/pprof\/?$/, "/debug/");
  const base = root === endpoint ? (endpoint.endsWith("/") ? endpoint : `${endpoint}/`) : root;
  const view = `fgprof?seconds=${durationSecs}&format=folded`;
  try {
    return await fetchPprofProfile(base, view, {
      ...(options.timeout === undefined
        ? { timeout: (durationSecs + 30) * 1000 }
        : { timeout: options.timeout }),
      ...(options.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: options.maxOutputBytes }),
    });
  } catch (error: unknown) {
    if (
      isPerfError(error) &&
      error.code === PerfErrorCode.AttachFailed &&
      /HTTP 404/.test(error.message)
    ) {
      throw new PerfError(
        PerfErrorCode.AttachFailed,
        `Target does not expose an fgprof endpoint: ${base}${view}`,
        [
          "fgprof is not part of the standard net/http/pprof endpoints.",
          "Register github.com/felixge/fgprof in the target: http.Handle(\"/debug/fgprof\", fgprof.Handler()).",
        ],
        { cause: error },
      );
    }
    throw error;
  }
}

/** Run `go test` with profile flags and collect the profile files */
export async function runGoBench(
  command: string[],
  options: {
    timeout?: number;
    benchTime?: string;
    profiles?: Array<"cpu" | "mem" | "block" | "mutex">;
    outputDir?: string;
  } = {},
): Promise<string[]> {
  if (command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "go test bench requires a package pattern",
      ["Pass a package such as ./... explicitly."],
    );
  }
  const outputDir = options.outputDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "gobench-")));
  await fs.mkdir(outputDir, { recursive: true });
  const profiles = options.profiles ?? ["cpu"];
  const args = ["test", ...(options.benchTime === undefined ? [] : ["-benchtime", options.benchTime])];
  for (const profile of profiles) {
    args.push(
      profile === "cpu"
        ? `-cpuprofile=${path.join(outputDir, "cpu.pprof")}`
        : profile === "mem"
          ? `-memprofile=${path.join(outputDir, "mem.pprof")}`
          : profile === "block"
            ? `-blockprofile=${path.join(outputDir, "block.pprof")}`
            : `-mutexprofile=${path.join(outputDir, "mutex.pprof")}`,
    );
  }
  args.push(...command);
  await new Promise<void>((resolve, reject) => {
    // `go test` supervises the compiled test binary as its own child:
    // spawn grouped so the timeout below reaps the whole tree instead of
    // only the wrapper, which would orphan a running benchmark.
    const child = spawn("go", args, {
      stdio: "pipe",
      detached: process.platform !== "win32",
    });
    let stderr = "";
    const killTree = (): void => {
      if (child.pid !== undefined && process.platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // Group already gone; fall through to a single-process kill
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already gone
      }
    };
    const timer = setTimeout(() => {
      killTree();
      reject(
        new PerfError(
          PerfErrorCode.CommandTimeout,
          "go test bench timed out",
          ["Increase the timeout or shorten -benchtime."],
        ),
      );
    }, options.timeout ?? 120000);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error: Error) => {
      clearTimeout(timer);
      reject(
        new PerfError(
          PerfErrorCode.SpawnFailed,
          `Failed to run go test: ${error.message}`,
          ["Verify the Go toolchain is installed."],
          { cause: error },
        ),
      );
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new PerfError(
            PerfErrorCode.CommandFailed,
            `go test failed${stderr.trim() === "" ? "" : `: ${stderr.trim().split("\n").slice(0, 3).join(" ")}`}`,
            ["Verify the package builds and benchmarks exist."],
          ),
        );
        return;
      }
      resolve();
    });
  });
  const files: string[] = [];
  for (const profile of profiles) {
    const file =
      profile === "cpu"
        ? path.join(outputDir, "cpu.pprof")
        : profile === "mem"
          ? path.join(outputDir, "mem.pprof")
          : profile === "block"
            ? path.join(outputDir, "block.pprof")
            : path.join(outputDir, "mutex.pprof");
    try {
      await fs.access(file);
      files.push(file);
    } catch {
      // Profile flag produced no file; skip it
    }
  }
  return files;
}

/** Guard for trace-capable Go targets */
export function ensureGoTraceTarget(target: PerfTarget): void {
  if (
    target.runtime !== "go" &&
    target.runtime !== "native" &&
    target.runtime !== "unknown" &&
    target.pprofEndpoint === undefined
  ) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      `Target ${target.pid} is not a Go process (runtime: ${target.runtime})`,
      ["Use the matching profiler for the target runtime."],
    );
  }
}
