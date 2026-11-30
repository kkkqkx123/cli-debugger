/**
 * FlightRecorderMXBean operation sequence over JMX
 *
 * Live capture never opens the running recording directly (the server
 * rejects it). Each poll clones the running recording with stopOnClone,
 * streams the stopped clone to a file and discards the clone, so every
 * poll is a cumulative snapshot. Recording lifecycle is always cleaned
 * up: stop plus close, even when a poll fails.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { JmxConnectionOptions } from "./connection.js";
import { requireJmxServiceUrl, resolveJmxCredentials } from "./connection.js";
import { validateJfrFile } from "./serialization.js";
import { runJmxHelper } from "./transport.js";

/** Options for one remote JFR capture */
export interface RemoteJfrOptions {
  url: string;
  user?: string;
  password?: string;
  settings?: string;
  durationMs?: number;
  outputDir?: string;
  outputFile?: string;
  timeout?: number;
  maxOutputBytes?: number;
  jdkHome?: string;
  toolPaths?: Record<string, string>;
}

/** Result of one remote dump poll */
export interface RemoteJfrDump {
  file: string;
  bytes: number;
  truncated: boolean;
  recordingId: number;
}

function helperOptions(options: RemoteJfrOptions): {
  timeout?: number;
  maxOutputBytes?: number;
  jdkHome?: string;
  toolPaths?: Record<string, string>;
  user?: string;
  password?: string;
} {
  const credentials = resolveJmxCredentials(options);
  return {
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.maxOutputBytes === undefined
      ? {}
      : { maxOutputBytes: options.maxOutputBytes }),
    ...(options.jdkHome === undefined ? {} : { jdkHome: options.jdkHome }),
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...credentials,
  };
}

/** Start an unbounded recording (never with a fixed duration) */
export async function startRemoteRecording(options: RemoteJfrOptions): Promise<number> {
  const url = requireJmxServiceUrl(options.url);
  const settings = options.settings ?? "profile";
  if (settings.trim() === "") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "Invalid JFR settings profile",
      ["Use 'profile' or 'default'."],
    );
  }
  const parsed = await runJmxHelper(
    "start",
    ["--url", url, "--settings", settings, "--name", `perf-${Date.now()}`],
    helperOptions(options),
  );
  const recordingId = parsed["recordingId"];
  if (typeof recordingId !== "number" || !Number.isInteger(recordingId) || recordingId <= 0) {
    throw new PerfError(
      PerfErrorCode.JmxUnsupported,
      "JMX helper returned an invalid recording id",
      ["Retry the capture; check helper stderr for details."],
    );
  }
  return recordingId;
}

/** Clone a running recording and stream the clone to a file */
export async function dumpRemoteRecording(
  options: RemoteJfrOptions,
  recordingId: number,
): Promise<RemoteJfrDump> {
  const url = requireJmxServiceUrl(options.url);
  if (!Number.isInteger(recordingId) || recordingId <= 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid remote recording id: ${String(recordingId)}`,
      ["Start a recording before dumping it."],
    );
  }
  const outputDir =
    options.outputFile !== undefined
      ? path.dirname(options.outputFile)
      : (options.outputDir ?? os.tmpdir());
  await fs.mkdir(outputDir, { recursive: true });
  const file =
    options.outputFile ??
    path.join(outputDir, `jmx-jfr-${recordingId}-${Date.now()}.jfr`);
  const maxBytes = options.maxOutputBytes ?? 16 * 1024 * 1024;
  const parsed = await runJmxHelper(
    "dump",
    [
      "--url",
      url,
      "--recordingId",
      String(recordingId),
      "--output",
      file,
      "--maxBytes",
      String(maxBytes),
    ],
    helperOptions(options),
  );
  const validated = await validateJfrFile(file, url);
  return {
    file,
    bytes: validated.bytes,
    truncated: parsed["truncated"] === true,
    recordingId,
  };
}

/** Stop and close a remote recording (best effort) */
export async function stopRemoteRecording(
  options: RemoteJfrOptions,
  recordingId: number,
): Promise<void> {
  const url = requireJmxServiceUrl(options.url);
  try {
    await runJmxHelper(
      "stop",
      ["--url", url, "--recordingId", String(recordingId)],
      helperOptions(options),
    );
  } catch {
    // The JVM may already be gone; cleanup must not mask the capture result.
  }
}

/** One-shot remote capture: start, wait, dump, stop */
export async function captureRemoteRecording(
  options: RemoteJfrOptions,
): Promise<RemoteJfrDump> {
  const durationMs = options.durationMs ?? 15000;
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid JFR duration: ${String(durationMs)}`,
      ["Provide a positive durationMs in milliseconds."],
    );
  }
  const recordingId = await startRemoteRecording(options);
  try {
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    return await dumpRemoteRecording(options, recordingId);
  } finally {
    await stopRemoteRecording(options, recordingId);
  }
}

/** Narrow a PerfTarget-bound call to RemoteJfrOptions */
export function remoteOptionsFromTarget(
  target: { jmxEndpoint?: string },
  options: Omit<RemoteJfrOptions, "url"> & { url?: string } = {},
): RemoteJfrOptions {
  const url = options.url ?? target.jmxEndpoint ?? "";
  return {
    ...options,
    url,
  } satisfies JmxConnectionOptions & RemoteJfrOptions as RemoteJfrOptions;
}
