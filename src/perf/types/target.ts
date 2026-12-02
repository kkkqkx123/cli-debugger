/**
 * Perf target model
 *
 * Identity and discovery types for profiling targets.
 */

/**
 * Perf domain types
 *
 * Shared data model for performance analysis. The target model is kept
 * independent from debug protocol types so the perf domain can be used
 * with or without an active debug session.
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

/** Production overhead level of a profiling tool */
export type PerfOverhead = "low" | "medium" | "high" | "stw";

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

/** Fully resolved performance target */
export interface PerfTarget {
  pid: number;
  name?: string;
  runtime: PerfRuntime;

/** Linux /proc/<pid>/stat field 22; used to detect PID reuse */
  startTime?: number;
  /** Process owner uid, used for attach permission checks */
  uid?: number;
  /** Container / namespace identifier when detectable */
  containerId?: string;
  /** JDK home used to select matching jmap / jstack / jstat binaries */
  jdkHome?: string;
  /** Go pprof endpoint */
  pprofEndpoint?: string;
  /** Node inspector / CDP endpoint */
  cdpEndpoint?: string;
  /** JMX / JFR streaming endpoint */
  jmxEndpoint?: string;
  /** dotnet-monitor HTTP endpoint */
  dotnetMonitorEndpoint?: string;
  /** SSH endpoint (ssh://user@host[:port]) for remote tool execution */
  sshEndpoint?: string;
  /** Python interpreter path */
  pythonPath?: string;
  /** Optional language label when several runtimes share one binary */
  language?: string;
  source: PerfTargetSource;
  /** Debug session associated with this target */
  sessionId?: string;
  /** True when the target is on a remote host (daemon / SSH) */
  remote?: boolean;
}

/** A file produced by a profiling tool */
export interface PerfArtifact {
  path: string;
  bytes: number;
}

/** Result of a single external command */
export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;

/** True when output exceeded maxOutputBytes */
  truncated?: boolean;
  /** Files produced by the command */
  artifacts?: PerfArtifact[];
}

/** Lightweight per-process resource baseline */
export interface ProcessBaseline {
  pid: number;
  runtime: PerfRuntime;
  cpuPercent: number;
  rssBytes: number;
  pssBytes?: number;
  threadCount: number;
  ioReadBytes?: number;
  ioWriteBytes?: number;
  startTime?: number;
}

/** System-level snapshot (optionally scoped to a cgroup) */
export interface SystemSnapshot {
  timestamp: Date;
  cpuPercent: number;
  loadAvg: [number, number, number];
  memUsedBytes: number;
  memTotalBytes: number;
  swapUsedBytes?: number;
  cgroup?: {
    cpuQuota?: number;
    memoryCurrentBytes?: number;
    oomEvents?: number;
  };
}
