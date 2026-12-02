/**
 * Cross-domain perf target contract
 *
 * Protocol clients expose these hints without depending on the perf domain.
 */

/** Runtime classification for a performance target */
export type PerfRuntime =
  | "jvm"
  | "go"
  | "python"
  | "js"
  | "rust"
  | "dotnet"
  | "ruby"
  | "php"
  | "native"
  | "unknown";

/** How a target was discovered */
export type PerfTargetSource = "pid" | "port" | "name" | "endpoint";

/**
 * Optional hints supplied by a protocol client.
 *
 * A hint only carries information the client actually knows. Resolving the
 * PID, runtime and JDK home is the responsibility of TargetResolver.
 */
export interface PerfTargetHint {
  /** Port that can be reverse-mapped to a process (JDWP / debug adapter) */
  port?: number;
  /** PID already known by the client (daemon launch, dlv ProcessPid, DAP process event) */
  launchPid?: number;
  /** Node inspector / CDP port */
  cdpPort?: number;
  /** Go pprof endpoint */
  pprofEndpoint?: string;
  /** JMX / JFR streaming endpoint */
  jmxEndpoint?: string;
  /** dotnet-monitor HTTP endpoint */
  dotnetMonitorEndpoint?: string;
  /** Remote host, when the target is not on localhost */
  host?: string;
  /** Process name hint for platforms without a PID */
  name?: string;
  /** Runtime hint supplied by the protocol */
  runtime?: PerfRuntime;
  /** Hint source */
  source?: PerfTargetSource;
}
