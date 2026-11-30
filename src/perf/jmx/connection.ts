/**
 * JMX connection management (credentials plus helper invocation)
 *
 * Only the FlightRecorderMXBean operation whitelist is exposed; there is
 * no generic MBean invoke entry point. Credentials come from explicit
 * options or DEBUGGER_PERF_JMX_USER / DEBUGGER_PERF_JMX_PASSWORD and are
 * forwarded to the helper through the environment, never through argv,
 * config files or logs.
 */

import { PerfError, PerfErrorCode } from "../errors.js";
import { JMX_PASSWORD_ENV, JMX_USER_ENV } from "../security.js";
import { parseJmxServiceUrl, probeJmxRegistry } from "./registry.js";
import { runJmxHelper } from "./transport.js";

/** Connection options for one JMX endpoint */
export interface JmxConnectionOptions {
  url: string;
  user?: string;
  password?: string;
  timeout?: number;
  maxOutputBytes?: number;
  jdkHome?: string;
  toolPaths?: Record<string, string>;
}

/** Resolve credentials from options, falling back to the environment */
export function resolveJmxCredentials(options: Pick<JmxConnectionOptions, "user" | "password">): {
  user?: string;
  password?: string;
} {
  const envUser = process.env[JMX_USER_ENV];
  const envPassword = process.env[JMX_PASSWORD_ENV];
  const user = options.user ?? (envUser === undefined || envUser === "" ? undefined : envUser);
  const password =
    options.password ?? (envPassword === undefined || envPassword === "" ? undefined : envPassword);
  return {
    ...(user === undefined ? {} : { user }),
    ...(password === undefined ? {} : { password }),
  };
}

/** Require a JMX service URL and reject jstatd shapes explicitly */
export function requireJmxServiceUrl(url: string | undefined): string {
  if (url === undefined || url.trim() === "") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      "A JMX service URL is required for JMX JFR streaming",
      ["Use service:jmx:rmi:///jndi/rmi://host:port/jmxrmi."],
    );
  }
  if (url.startsWith("jstatd://") || /^\d+@[^:/]+(?::\d+)?$/.test(url.trim())) {
    throw new PerfError(
      PerfErrorCode.InvalidTarget,
      "jstatd endpoints expose GC counters, not JFR event streams",
      [
        "Use service:jmx:rmi:///jndi/rmi://host:port/jmxrmi for JFR streaming.",
        "Or keep the jstatd URL and run gcAnalysis instead of jfrAnalysis.",
      ],
    );
  }
  if (!url.startsWith("service:jmx:")) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid JMX URL: '${url}'`,
      ["Use service:jmx:rmi:///jndi/rmi://host:port/jmxrmi."],
    );
  }
  return url;
}

/** Probe FlightRecorder availability without starting a recording */
export async function probeFlightRecorder(options: JmxConnectionOptions): Promise<{
  flightRecorder: boolean;
  configurations: number;
  recordings: number;
  javaVersion: string;
}> {
  const url = requireJmxServiceUrl(options.url);
  const endpoint = parseJmxServiceUrl(url);
  const reachable = await probeJmxRegistry(endpoint.host, endpoint.port, Math.min(options.timeout ?? 5000, 5000));
  if (!reachable) {
    throw new PerfError(
      PerfErrorCode.JmxUnreachable,
      `JMX registry at ${endpoint.host}:${endpoint.port} is unreachable`,
      [
        "Verify the JMX host and port are reachable from this host.",
        "Fix the RMI port with -Dcom.sun.management.jmxremote.rmi.port=<port> and open it.",
      ],
    );
  }
  const credentials = resolveJmxCredentials(options);
  const parsed = await runJmxHelper(
    "probe",
    ["--url", url],
    {
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options.maxOutputBytes === undefined
        ? {}
        : { maxOutputBytes: options.maxOutputBytes }),
      ...(options.jdkHome === undefined ? {} : { jdkHome: options.jdkHome }),
      ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
      ...credentials,
    },
  );
  return {
    flightRecorder: parsed["flightRecorder"] === true,
    configurations: typeof parsed["configurations"] === "number" ? parsed["configurations"] : 0,
    recordings: typeof parsed["recordings"] === "number" ? parsed["recordings"] : 0,
    javaVersion: typeof parsed["javaVersion"] === "string" ? parsed["javaVersion"] : "unknown",
  };
}
