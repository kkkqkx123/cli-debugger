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
import { PerfError, PerfErrorCode } from "../errors.js";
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

/** Fetch fgprof off-CPU profile when the target enables it */
export async function fetchFgprof(
  endpoint: string,
  options: RunGoTraceOptions & { durationMs?: number } = {},
): Promise<{ file: string; bytes: number }> {
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 5000) / 1000));
  const base = endpoint.endsWith("/") ? endpoint : `${endpoint}/`;
  return fetchPprofProfile(base, `fgprof?seconds=${durationSecs}`, {
    ...(options.timeout === undefined
      ? { timeout: (durationSecs + 30) * 1000 }
      : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
  });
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
    const child = spawn("go", args, { stdio: "pipe" });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error: Error) => {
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
    setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new PerfError(
          PerfErrorCode.CommandTimeout,
          "go test bench timed out",
          ["Increase the timeout or shorten -benchtime."],
        ),
      );
    }, options.timeout ?? 120000).unref();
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
