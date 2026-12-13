/**
 * JFR toolchain helpers (jcmd JFR.start / JFR.dump + jfr print --json)
 *
 * JFR is the low-overhead JDK flight recorder. Recording runs inside the
 * target JVM via jcmd, the .jfr file is parsed locally with `jfr print`.
 * Remote or container targets can stream events without local Attach when
 * JMX / JFR streaming is enabled (see remote.ts).
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PerfError, PerfErrorCode } from "../errors.js";
import { parseJfrEvents } from "../parsers/jvm/jfr-events.js";
import { parseJfrJson } from "../parsers/jvm/jfr.js";
import { ensureJvmTarget, resolveJdkToolPath } from "./jdk.js";
import { LocalCommandRunner } from "../runners/runner.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { JfrEventsResult, JfrSummary, PerfTarget } from "../types/index.js";

/** Options for JFR operations */
export interface RunJfrOptions {
  timeout?: number;
  maxOutputBytes?: number;
  jdkHome?: string;
  toolPaths?: Record<string, string>;
  settings?: string;
  outputDir?: string;
  runner?: ExternalCommandRunner;
}

/** Credentials and endpoint for remote JMX JFR streaming */
export interface RemoteJfrStreamOptions {
  jmxUrl: string;
  user?: string;
  password?: string;
  settings?: string;
  timeout?: number;
  maxOutputBytes?: number;
  jdkHome?: string;
  toolPaths?: Record<string, string>;
  outputDir?: string;
}

function toolOptions(options: RunJfrOptions): {
  timeout?: number;
  maxOutputBytes?: number;
  jdkHome?: string;
  toolPaths?: Record<string, string>;
} {
  return {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    ...(options.jdkHome === undefined ? {} : { jdkHome: options.jdkHome }),
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
  };
}

async function runJcmd(
  target: PerfTarget,
  args: string[],
  options: RunJfrOptions,
): Promise<string> {
  const executable = resolveJdkToolPath("jcmd", target, toolOptions(options));
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'jcmd' was not found",
      ["Install a JDK matching the target JVM and ensure jcmd is on PATH."],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, args, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
  });
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `jcmd failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Verify the target JVM supports JFR (JDK 11+, streaming needs 14+)."],
    );
  }
  return result.stdout;
}

/** Start a JFR recording inside the target JVM */
export async function startJfrRecording(
  target: PerfTarget,
  options: RunJfrOptions & { name?: string; durationSecs?: number } = {},
): Promise<string> {
  ensureJvmTarget(target);
  const name = options.name ?? `perf-${Date.now()}`;
  const args = [
    String(target.pid),
    "JFR.start",
    `name=${name}`,
    ...(options.settings === undefined ? [] : [`settings=${options.settings}`]),
    ...(options.durationSecs === undefined
      ? []
      : [`duration=${options.durationSecs}s`]),
  ];
  await runJcmd(target, args, options);
  return name;
}

/** Dump a JFR recording to a .jfr file */
export async function dumpJfrRecording(
  target: PerfTarget,
  recordingName: string,
  options: RunJfrOptions & { file?: string } = {},
): Promise<{ file: string; bytes: number }> {
  ensureJvmTarget(target);
  const outputDir = options.outputDir ?? os.tmpdir();
  await fs.mkdir(outputDir, { recursive: true });
  const file =
    options.file ?? path.join(outputDir, `recording-${target.pid}-${Date.now()}.jfr`);
  await runJcmd(
    target,
    [String(target.pid), "JFR.dump", `name=${recordingName}`, `filename=${file}`],
    options,
  );
  let bytes = 0;
  try {
    bytes = (await fs.stat(file)).size;
  } catch {
    // Recording dumped on the daemon host; size unknown locally
  }
  return { file, bytes };
}

/** Parse a .jfr file with `jfr print --json` */
export async function printJfrFile(
  file: string,
  target?: PerfTarget,
  options: RunJfrOptions = {},
): Promise<JfrSummary> {
  const executable = resolveJdkToolPath("jfr", target, toolOptions(options));
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'jfr' was not found",
      ["Install JDK 14+ and ensure the jfr tool is on PATH."],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, ["print", "--json", file], {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    rawArgs: true,
  });
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `jfr print failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Verify the .jfr file was produced by a compatible JDK."],
    );
  }
  return parseJfrJson(result.stdout, { file });
}

/** Record for durationMs then dump and parse (one-shot JFR capture) */
export async function captureJfr(
  target: PerfTarget,
  options: RunJfrOptions & { durationMs?: number } = {},
): Promise<JfrSummary> {
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 15000) / 1000));
  // No duration= on start: duration-bound recordings auto-finalize and can
  // no longer be dumped by name. Dump the running recording, then stop it.
  const name = await startJfrRecording(target, options);
  await new Promise((resolve) => setTimeout(resolve, durationSecs * 1000));
  const { file, bytes } = await dumpJfrRecording(target, name, options);
  void bytes;
  await stopJfrRecording(target, name, options).catch(() => undefined);
  return printJfrFile(file, target, options);
}

/** Stop a named JFR recording */
export async function stopJfrRecording(
  target: PerfTarget,
  recordingName: string,
  options: RunJfrOptions = {},
): Promise<void> {
  ensureJvmTarget(target);
  await runJcmd(target, [String(target.pid), "JFR.stop", `name=${recordingName}`], options);
}

/** One-shot JFR capture through a direct JMX endpoint (no Attach, no daemon) */
export async function captureJfrRemote(
  options: RemoteJfrStreamOptions & { durationMs?: number; file?: string },
): Promise<JfrSummary> {
  const { isJstatdEndpoint } = await import("../runners/remote.js");
  if (isJstatdEndpoint(options.jmxUrl)) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "jstatd endpoints expose GC counters, not JFR event streams",
      [
        "Use service:jmx:rmi:///jndi/rmi://host:port/jmxrmi for JFR streaming.",
        "Or keep the jstatd URL and run gcAnalysis instead.",
      ],
    );
  }
  const { captureRemoteRecording } = await import("../jmx/flight-recorder.js");
  const dump = await captureRemoteRecording({
    url: options.jmxUrl,
    ...(options.user === undefined ? {} : { user: options.user }),
    ...(options.password === undefined ? {} : { password: options.password }),
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    durationMs: options.durationMs ?? 15000,
    ...(options.outputDir === undefined ? {} : { outputDir: options.outputDir }),
    ...(options.file === undefined ? {} : { outputFile: options.file }),
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    ...(options.jdkHome === undefined ? {} : { jdkHome: options.jdkHome }),
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
  });
  void dump.truncated;
  return printJfrFile(dump.file, undefined, {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    ...(options.jdkHome === undefined ? {} : { jdkHome: options.jdkHome }),
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
  });
}

/**
 * Print a .jfr file and aggregate allocation, socket, lock and exception
 * events into an event-level result (jvm.jfr.events capability).
 */
export async function printJfrEventsFile(
  file: string,
  target?: PerfTarget,
  options: RunJfrOptions = {},
): Promise<JfrEventsResult> {
  const executable = resolveJdkToolPath("jfr", target, toolOptions(options));
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'jfr' was not found",
      ["Install JDK 14+ and ensure the jfr tool is on PATH."],
    );
  }
  const runner = options.runner ?? new LocalCommandRunner();
  const result = await runner.run(executable, ["print", "--json", file], {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    rawArgs: true,
  });
  if (result.exitCode !== 0) {
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `jfr print failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
      ["Verify the .jfr file was produced by a compatible JDK."],
    );
  }
  return parseJfrEvents(result.stdout, { file });
}

/** Record for durationMs then dump and parse event-level aggregation */
export async function captureJfrEvents(
  target: PerfTarget,
  options: RunJfrOptions & { durationMs?: number } = {},
): Promise<JfrEventsResult> {
  const durationSecs = Math.max(1, Math.round((options.durationMs ?? 15000) / 1000));
  // Duration-bound recordings auto-finalize and can no longer be dumped
  // by name; dump the running recording first, then stop it.
  const name = await startJfrRecording(target, options);
  await new Promise((resolve) => setTimeout(resolve, durationSecs * 1000));
  const { file } = await dumpJfrRecording(target, name, options);
  await stopJfrRecording(target, name, options).catch(() => undefined);
  return printJfrEventsFile(file, target, options);
}
