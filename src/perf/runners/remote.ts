/**
 * Remote targets — JMX / JFR streaming / SSH / daemon routing
 *
 * Local Attach tools only work on the target host. Remote JVMs are read
 * through JMX / JFR streaming endpoints, remote Go through pprof HTTP
 * and remote Node through CDP. Everything else must run on the target
 * host via the daemon (or SSH for P2 setups).
 */

import net from "node:net";
import { PerfError, PerfErrorCode } from "../errors.js";
import type { PerfTarget } from "../types/index.js";

/** Remote execution channels */
export type RemoteChannel =
  | "jmx"
  | "jfr-streaming"
  | "pprof"
  | "cdp"
  | "dotnet-monitor"
  | "daemon"
  | "ssh";

/** Parsed remote endpoint */
export interface RemoteEndpoint {
  channel: RemoteChannel;
  host: string;
  port: number;
  path?: string;
}

/** Whether a target lives on a remote host */
export function isRemoteTarget(target: PerfTarget): boolean {
  return target.remote === true || target.pid === 0;
}

/** Parse a JMX service URL into host and port */
export function parseJmxUrl(url: string): { host: string; port: number } {
  // JMX service URLs contain two '//' segments; the target host is the last one.
  const match = /.*\/\/([^/:]+)(?::(\d+))?/.exec(url);
  if (match === null || match[1] === undefined) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Invalid JMX URL: '${url}'`,
      ["Use service:jmx:rmi:///jndi/rmi://host:port/jmxrmi."],
    );
  }
  return { host: match[1], port: match[2] === undefined ? 9999 : Number.parseInt(match[2], 10) };
}

/** Parsed jstatd endpoint: RMI registry host/port plus the target VM id */
export interface JstatdEndpoint {
  host: string;
  port: number;
  vmid: number;
}

/**
 * Parse a jstatd endpoint into host, registry port and VM id.
 * Accepts `jstatd://host[:port]/vmid` and `<vmid>@host[:port]` forms.
 */
export function parseJstatdEndpoint(url: string): JstatdEndpoint {
  const trimmed = url.trim();
  const jstatd = /^jstatd:\/\/([^/:]+)(?::(\d+))?\/(\d+)\/?$/.exec(trimmed);
  if (jstatd !== null && jstatd[1] !== undefined && jstatd[3] !== undefined) {
    const port = jstatd[2] === undefined ? 1099 : Number.parseInt(jstatd[2], 10);
    const vmid = Number.parseInt(jstatd[3], 10);
    if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(vmid) || vmid < 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid jstatd endpoint: '${url}'`,
        ["Use jstatd://host[:port]/vmid with a numeric VM id."],
      );
    }
    return { host: jstatd[1], port, vmid };
  }
  const atForm = /^(\d+)@([^:/]+)(?::(\d+))?$/.exec(trimmed);
  if (atForm !== null && atForm[1] !== undefined && atForm[2] !== undefined) {
    const port = atForm[3] === undefined ? 1099 : Number.parseInt(atForm[3], 10);
    const vmid = Number.parseInt(atForm[1], 10);
    if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(vmid) || vmid < 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid jstatd endpoint: '${url}'`,
        ["Use <vmid>@host[:port] with a numeric VM id."],
      );
    }
    return { host: atForm[2], port, vmid };
  }
  throw new PerfError(
    PerfErrorCode.InvalidInput,
    `Invalid jstatd endpoint: '${url}'`,
    ["Use jstatd://host[:port]/vmid or <vmid>@host[:port]."],
  );
}

/** Options for a direct JMX connection (credentials never enter config files) */
export interface JmxConnectionRequest {
  url: string;
  user?: string;
  password?: string;
  timeout?: number;
  maxOutputBytes?: number;
}

/** Whether a target can stream JFR directly (JMX service URL, not jstatd) */
export function supportsJfrStreaming(target: PerfTarget): boolean {
  return (
    target.remote === true &&
    target.jmxEndpoint !== undefined &&
    target.jmxEndpoint.startsWith("service:jmx:")
  );
}

/** Probe a direct JMX registry for TCP reachability */
export async function probeJmx(
  host: string,
  port: number,
  timeout = 5000,
): Promise<boolean> {
  return probeTcpEndpoint(host, port, timeout);
}

/** Reachability matrix for JMX initiators (who can dial the JMX port) */
export function describeJmxReachability(localReachable: boolean): string[] {
  if (localReachable) {
    return ["This host reaches the JMX port; stream directly from here."];
  }
  return [
    "This host cannot reach the JMX port and the daemon cannot help: it faces the same RMI handshake.",
    "Run `dap perf` on a host that reaches the JMX port, or run it on the target host.",
    "For GC counters only, opening jstatd on the target is an alternative.",
  ];
}

/** Whether an endpoint string addresses a jstatd registry */
export function isJstatdEndpoint(url: string | undefined): boolean {
  if (url === undefined) {
    return false;
  }
  const trimmed = url.trim();
  return trimmed.startsWith("jstatd://") || /^\d+@[^:/]+(?::\d+)?$/.test(trimmed);
}

/** Probe a jstatd RMI registry for reachability */
export async function probeJstatd(host: string, port = 1099, timeout = 5000): Promise<boolean> {
  return probeTcpEndpoint(host, port, timeout);
}

/** Probe a TCP endpoint (JMX / pprof / CDP) for reachability */
export function probeTcpEndpoint(host: string, port: number, timeout = 5000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    const done = (result: boolean): void => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeout);
    socket.on("connect", () => done(true));
    socket.on("timeout", () => done(false));
    socket.on("error", () => done(false));
  });
}

/** Describe how a remote target should be analyzed */
export function describeRemoteTarget(target: PerfTarget): {
  channel: RemoteChannel;
  guidance: string[];
} {
  if (!isRemoteTarget(target)) {
    return {
      channel: "daemon",
      guidance: ["Target is local; run tools directly."],
    };
  }
  if (target.sshEndpoint !== undefined) {
    return {
      channel: "ssh",
      guidance: [
        `Run tools on the remote host through ${target.sshEndpoint}.`,
        "Use SshCommandRunner or dap perf exec --ssh for remote execution.",
      ],
    };
  }
  if (target.jmxEndpoint !== undefined) {
    if (isJstatdEndpoint(target.jmxEndpoint)) {
      return {
        channel: "jmx",
        guidance: [
          `Read GC counters through jstatd at ${target.jmxEndpoint}.`,
          "Use gcAnalysis with the jstatd endpoint; Attach tools stay unavailable.",
        ],
      };
    }
    return {
      channel: "jfr-streaming",
      guidance: [
        `Stream JFR events through ${target.jmxEndpoint} (clone + readStream polls).`,
        "Use jfrAnalysis with the remote endpoint; Attach tools stay unavailable.",
        "Plain RMI is unencrypted: prefer a jump host or private network.",
        "When the stub redirects to an ephemeral port, fix it with -Dcom.sun.management.jmxremote.rmi.port=<port>.",
      ],
    };
  }
  if (target.pprofEndpoint !== undefined) {
    return {
      channel: "pprof",
      guidance: [`Fetch pprof profiles from ${target.pprofEndpoint} over HTTP.`],
    };
  }
  if (target.cdpEndpoint !== undefined) {
    return {
      channel: "cdp",
      guidance: [`Sample through the CDP endpoint ${target.cdpEndpoint}.`],
    };
  }
  if (target.dotnetMonitorEndpoint !== undefined) {
    return {
      channel: "dotnet-monitor",
      guidance: [
        `Query dotnet-monitor at ${target.dotnetMonitorEndpoint} for traces, metrics and dumps.`,
        "dotnet-monitor is HTTP based and works for remote and containerized targets.",
      ],
    };
  }
  return {
    channel: "daemon",
    guidance: [
      "This target is remote without a direct endpoint.",
      "Run the analysis through the daemon on the target host.",
      "Go pprof and Node CDP endpoints support remote targets directly.",
    ],
  };
}

/** Build a remote PerfTarget from an endpoint URL */
export function remoteTargetFromEndpoint(
  endpoint: string,
  runtime: PerfTarget["runtime"] = "unknown",
): PerfTarget {
  if (endpoint.startsWith("ssh://")) {
    return { pid: 0, runtime, source: "endpoint", remote: true, sshEndpoint: endpoint };
  }
  if (endpoint.startsWith("dotnet-monitor://")) {
    const rest = endpoint.slice("dotnet-monitor://".length).replace(/\/+$/, "");
    const authority = rest.split("/")[0] ?? "127.0.0.1";
    const authorityWithPort = /:\d+$/.test(authority) ? authority : `${authority}:52323`;
    return {
      pid: 0,
      runtime: runtime === "unknown" ? "dotnet" : runtime,
      source: "endpoint",
      remote: true,
      dotnetMonitorEndpoint: `http://${authorityWithPort}`,
    };
  }
  if (isJstatdEndpoint(endpoint)) {
    return {
      pid: 0,
      runtime: runtime === "unknown" ? "jvm" : runtime,
      source: "endpoint",
      remote: true,
      jmxEndpoint: endpoint,
    };
  }
  if (endpoint.startsWith("service:jmx:") || endpoint.includes("jmx")) {
    return { pid: 0, runtime, source: "endpoint", remote: true, jmxEndpoint: endpoint };
  }
  if (endpoint.startsWith("ws://") || endpoint.startsWith("wss://")) {
    return { pid: 0, runtime: runtime === "unknown" ? "js" : runtime, source: "endpoint", remote: true, cdpEndpoint: endpoint };
  }
  return {
    pid: 0,
    runtime: runtime === "unknown" ? "go" : runtime,
    source: "endpoint",
    remote: true,
    pprofEndpoint: endpoint,
  };
}
