/**
 * JFR chunk assembly and validation (read-side serialization subset)
 *
 * The helper transports raw JFR bytes; this module owns every byte-level
 * decision on the Node side: magic validation, size limits and fail-closed
 * handling of truncated or corrupt payloads. Event semantics stay inside
 * the existing `jfr print` parser and are never duplicated here.
 */

import fs from "node:fs/promises";
import { PerfError, PerfErrorCode } from "../errors.js";

/** JFR file magic: "FLR\\0" */
export const JFR_MAGIC = Buffer.from([0x46, 0x4c, 0x52, 0x00]);

/** Minimum plausible JFR file size (header plus one chunk) */
export const MIN_JFR_BYTES = 64;

/** Check whether a buffer starts with the JFR magic */
export function hasJfrMagic(bytes: Uint8Array): boolean {
  if (bytes.length < JFR_MAGIC.length) {
    return false;
  }
  for (let index = 0; index < JFR_MAGIC.length; index += 1) {
    if (bytes[index] !== JFR_MAGIC[index]) {
      return false;
    }
  }
  return true;
}

/** Validate an in-memory JFR payload, failing closed on mismatch */
export function validateJfrPayload(bytes: Uint8Array, source: string): void {
  if (bytes.length < MIN_JFR_BYTES) {
    throw new PerfError(
      PerfErrorCode.JmxUnsupported,
      `JFR stream from ${source} is too short (${bytes.length} bytes)`,
      [
        "Retry the capture with a longer duration.",
        "Verify the target JVM runs JDK 14+ with FlightRecorder enabled.",
      ],
    );
  }
  if (!hasJfrMagic(bytes)) {
    throw new PerfError(
      PerfErrorCode.JmxUnsupported,
      `JFR stream from ${source} has an unrecognized header`,
      [
        "The stream may have been truncated or redirected through a firewall.",
        "Retry on a direct JMX port with jmxremote.rmi.port fixed.",
      ],
    );
  }
}

/** Validate a dumped .jfr file on disk */
export async function validateJfrFile(
  file: string,
  source: string,
): Promise<{ bytes: number }> {
  let stat: { size: number };
  try {
    stat = await fs.stat(file);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.JmxUnsupported,
      `JFR dump file is missing: ${file}`,
      ["Retry the remote capture; the helper may have been killed."],
      { cause: error },
    );
  }
  if (stat.size < MIN_JFR_BYTES) {
    throw new PerfError(
      PerfErrorCode.JmxUnsupported,
      `JFR stream from ${source} is too short (${stat.size} bytes)`,
      [
        "Retry the capture with a longer duration.",
        "Verify the target JVM runs JDK 14+ with FlightRecorder enabled.",
      ],
    );
  }
  const handle = await fs.open(file, "r");
  try {
    const header = Buffer.alloc(JFR_MAGIC.length);
    await handle.read(header, 0, header.length, 0);
    if (!hasJfrMagic(header)) {
      throw new PerfError(
        PerfErrorCode.JmxUnsupported,
        `JFR stream from ${source} has an unrecognized header`,
        [
          "The stream may have been truncated or redirected through a firewall.",
          "Retry on a direct JMX port with jmxremote.rmi.port fixed.",
        ],
      );
    }
  } finally {
    await handle.close();
  }
  return { bytes: stat.size };
}

/** Parse one JSON line emitted by the Java helper, failing closed */
export function parseHelperJsonLine(stdout: string, operation: string): Record<string, unknown> {
  const line = stdout
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith("{"))
    .pop();
  if (line === undefined) {
    throw new PerfError(
      PerfErrorCode.JmxUnsupported,
      `JMX helper produced no JSON for ${operation}`,
      [
        "Verify 'java' (JDK 14+) is installed and on PATH.",
        "Check helper stderr for the underlying failure.",
      ],
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.JmxUnsupported,
      `JMX helper produced invalid JSON for ${operation}`,
      ["Verify the helper source matches the installed JDK."],
      { cause: error },
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new PerfError(
      PerfErrorCode.JmxUnsupported,
      `JMX helper produced invalid JSON for ${operation}`,
      ["Verify the helper source matches the installed JDK."],
    );
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record["error"] === "string") {
    throw mapHelperError(String(record["error"]), String(record["message"] ?? ""));
  }
  return record;
}

/** Map a helper error code to the additive PerfError codes */
export function mapHelperError(code: string, message: string): PerfError {
  if (code.includes("UNREACHABLE")) {
    return new PerfError(
      PerfErrorCode.JmxUnreachable,
      message === "" ? "JMX endpoint is unreachable" : message,
      [
        "Verify the JMX host and port; the RMI stub may redirect to an ephemeral port.",
        "Fix the server port with -Dcom.sun.management.jmxremote.rmi.port=<port> and open it.",
        "When only jstatd is open, use jstatd://host[:port]/vmid for GC sampling instead.",
      ],
    );
  }
  if (code.includes("AUTH_FAILED")) {
    return new PerfError(
      PerfErrorCode.JmxAuthFailed,
      message === "" ? "JMX authentication failed" : message,
      [
        "Pass the monitor role through DEBUGGER_PERF_JMX_USER / DEBUGGER_PERF_JMX_PASSWORD.",
        "Verify jmxremote.password permissions (600, owner-only readable).",
      ],
    );
  }
  if (code.includes("UNSUPPORTED") || code.includes("USAGE")) {
    return new PerfError(
      PerfErrorCode.JmxUnsupported,
      message === "" ? "JMX JFR streaming is not supported here" : message,
      [
        "The target needs JDK 14+ with jdk.management.jfr enabled.",
        "Use a predefined configuration of 'profile' or 'default'.",
        "Without JMX, run the analysis through the daemon on the target host.",
      ],
    );
  }
  if (/refused|timed out|no such host|unreachable/i.test(message)) {
    return new PerfError(
      PerfErrorCode.JmxUnreachable,
      message,
      [
        "Verify the JMX host and port are reachable from this host.",
        "Fix the RMI port and open it through the firewall.",
      ],
    );
  }
  if (/auth|credentials|access denied|security/i.test(message)) {
    return new PerfError(
      PerfErrorCode.JmxAuthFailed,
      message,
      ["Check the JMX monitor credentials and password file permissions."],
    );
  }
  return new PerfError(
    PerfErrorCode.CommandFailed,
    message === "" ? `JMX helper failed (${code})` : message,
    ["Retry with a longer timeout.", "Check helper stderr for details."],
  );
}
