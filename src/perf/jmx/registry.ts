/**
 * RMI registry endpoint handling for JMX service URLs
 *
 * JMX Remote runs on RMI: the client first contacts the RMI registry
 * (lookup "jmxrmi"), follows the RMIServer stub to its live endpoint and
 * then tunnels every MXBean call through it. Firewalls that only open the
 * registry port break the second hop, so an unreachable redirect is
 * reported as perf.jmx_unreachable with a firewall fix instead of a bare
 * timeout. The actual stub handshake stays inside the JDK helper; this
 * module only parses endpoints and probes TCP reachability.
 */

import { PerfError, PerfErrorCode } from "../errors.js";
import { probeTcpEndpoint } from "../runners/remote.js";

/** Parsed JMX service endpoint */
export interface JmxServiceEndpoint {
  host: string;
  port: number;
  url: string;
}

/** Whether a string is a JMX service URL (not a jstatd endpoint) */
export function isJmxServiceUrl(url: string | undefined): boolean {
  if (url === undefined) {
    return false;
  }
  return url.startsWith("service:jmx:");
}

/** Parse a JMX service URL into host and port */
export function parseJmxServiceUrl(url: string): JmxServiceEndpoint {
  // JMX URLs embed the RMI registry address in the last '//host:port' part.
  const match = /.*\/\/([^/:]+)(?::(\d+))?/.exec(url);
  if (match === null || match[1] === undefined) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid JMX URL: '${url}'`,
      ["Use service:jmx:rmi:///jndi/rmi://host:port/jmxrmi."],
    );
  }
  const port = match[2] === undefined ? 9999 : Number.parseInt(match[2], 10);
  if (!Number.isInteger(port) || port <= 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid JMX URL: '${url}'`,
      ["Use service:jmx:rmi:///jndi/rmi://host:port/jmxrmi."],
    );
  }
  return { host: match[1], port, url };
}

/** Probe a JMX registry for TCP reachability */
export async function probeJmxRegistry(
  host: string,
  port: number,
  timeout = 5000,
): Promise<boolean> {
  return probeTcpEndpoint(host, port, timeout);
}

/** Describe how a JMX URL resolves, for error guidance */
export function describeJmxEndpoint(url: string): string[] {
  const endpoint = parseJmxServiceUrl(url);
  return [
    `JMX registry at ${endpoint.host}:${endpoint.port}.`,
    "The RMI stub may redirect to a second port; open it or fix it with -Dcom.sun.management.jmxremote.rmi.port=<port>.",
    "Plain RMI is unencrypted: prefer a jump host or private network, never the public internet.",
  ];
}
