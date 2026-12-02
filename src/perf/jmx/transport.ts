/**
 * JDK helper transport for JMX/JFR streaming
 *
 * One short-lived `java JmxJfrStreamer.java <command>` per operation:
 * stateless like every other perf tool, so no DGC lease can outlive the
 * call. Secrets travel only through the environment (JMX_JFR_USER /
 * JMX_JFR_PASSWORD); argv and logs never contain them. Timeouts reuse
 * the CommandRunOptions semantics.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findExecutable } from "../capability.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { LocalCommandRunner } from "../runners/runner.js";
import { sanitizeArgs } from "../security.js";
import { JMX_JFR_HELPER_CLASS, JMX_JFR_HELPER_SOURCE } from "./helperSource.js";
import { mapHelperError, parseHelperJsonLine } from "./serialization.js";

/** Options for one helper invocation */
export interface JmxHelperOptions {
  timeout?: number;
  maxOutputBytes?: number;
  jdkHome?: string;
  toolPaths?: Record<string, string>;
  user?: string;
  password?: string;
}

let cachedHelperFile: string | undefined;

/** Materialize the embedded helper source to a temp file */
export async function ensureHelperFile(): Promise<string> {
  if (cachedHelperFile !== undefined) {
    return cachedHelperFile;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jmx-jfr-"));
  const file = path.join(dir, `${JMX_JFR_HELPER_CLASS}.java`);
  await fs.writeFile(file, JMX_JFR_HELPER_SOURCE, "utf8");
  cachedHelperFile = file;
  return file;
}

/** Resolve the `java` launcher capable of single-file runs (JDK 11+) */
export function resolveJavaLauncher(options: JmxHelperOptions = {}): string {
  const executable = findExecutable("java", {
    ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    ...(options.jdkHome === undefined ? {} : { jdkHome: options.jdkHome }),
  });
  if (executable === undefined) {
    throw new PerfError(
      PerfErrorCode.ToolNotFound,
      "Executable 'java' was not found",
      [
        "Install JDK 14+ and ensure java is on PATH for JMX JFR streaming.",
        "Set plugins.perf.jdkHome or toolPaths['java'] explicitly.",
      ],
    );
  }
  return executable;
}

/** Run one helper command and return its parsed JSON line */
export async function runJmxHelper(
  command: "probe" | "start" | "dump" | "stop",
  args: string[],
  options: JmxHelperOptions = {},
): Promise<Record<string, unknown>> {
  const java = resolveJavaLauncher(options);
  const helperFile = await ensureHelperFile();
  const runner = new LocalCommandRunner();
  const env: Record<string, string> = {};
  if (options.user !== undefined && options.user !== "") {
    env["JMX_JFR_USER"] = options.user;
  }
  if (options.password !== undefined && options.password !== "") {
    env["JMX_JFR_PASSWORD"] = options.password;
  }
  let result: { exitCode: number; stdout: string; stderr: string };
  try {
    result = await runner.run(java, [helperFile, command, ...args], {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: options.maxOutputBytes }),
      rawArgs: true,
      env,
    });
  } catch (error) {
    if (error instanceof PerfError) {
      throw error;
    }
    throw new PerfError(
      PerfErrorCode.CommandFailed,
      `Failed to run JMX helper: ${(error as Error).message}`,
      ["Verify JDK 14+ is installed and reachable."],
      { cause: error },
    );
  }
  if (result.exitCode !== 0) {
    try {
      return parseHelperJsonLine(result.stdout, command);
    } catch (error) {
      if (error instanceof PerfError && result.stdout.includes('"error"')) {
        throw error;
      }
      // Fall through to stderr-based mapping below.
    }
    const detail = `${result.stderr.trim()}\n${result.stdout.trim()}`.trim();
    if (/refused|timed out|no such host|unreachable|failed to retrieve/i.test(detail)) {
      throw new PerfError(
        PerfErrorCode.JmxUnreachable,
        detail.split("\n").slice(0, 3).join(" ") || "JMX endpoint is unreachable",
        [
          "Verify the JMX host and port; the RMI stub may redirect to an ephemeral port.",
          "Fix the server port with -Dcom.sun.management.jmxremote.rmi.port=<port> and open it.",
        ],
      );
    }
    const redacted = sanitizeArgs([helperFile, command, ...args]).join(" ");
    void redacted;
    throw mapHelperError("JMX_JFR_FAILED", detail.split("\n").slice(0, 3).join(" "));
  }
  return parseHelperJsonLine(result.stdout, command);
}
