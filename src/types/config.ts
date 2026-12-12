/**
 * Configuration type definitions
 * Uses Zod for runtime validation
 */

import { z } from "zod";

/** Debug connection configuration schema */
export const DebugConfigSchema = z.object({
  protocol: z.string().min(1).default("jdwp"),
  host: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().positive().default(5005),
  /** Preferred timeout key; takes precedence over the deprecated `timeout` */
  timeoutMs: z.number().int().positive().optional(),
  /** @deprecated Use `timeoutMs`. Milliseconds; kept for backward compatibility. */
  timeout: z.number().int().positive().optional(),
})
  .passthrough()
  .transform((v): DebugConfig => ({
    ...v,
    timeout: v.timeoutMs ?? v.timeout ?? DEFAULT_DEBUG_TIMEOUT,
  }));

/** Debug connection configuration type (post-transform output) */
export type DebugConfig = {
  protocol: string;
  host: string;
  port: number;
  /** Present when provided via input; folded into `timeout` at parse time */
  timeoutMs?: number;
  timeout: number;
  [key: string]: unknown;
};
/** Partial debug configuration (for external API calls) */
export type PartialDebugConfig = Partial<DebugConfig>;

/** Default debug adapter port per protocol */
export const PROTOCOL_DEFAULT_PORTS: Record<string, number> = {
  jdwp: 5005,
  dlv: 2345,
  lldb: 12345,
  "py-debug": 5678,
  debugpy: 5678,
  "js-debug": 9229,
  dotnet: 4711,
  ruby: 1234,
  php: 9003,
};

/** Default host used when no explicit host is given */
export const DEFAULT_DEBUG_HOST = "127.0.0.1";

/** Default connection timeout in milliseconds */
export const DEFAULT_DEBUG_TIMEOUT = 30000;

/** Resolve the default port for a protocol, falling back to JDWP default */
export function resolveProtocolDefaultPort(protocol: string): number {
  return PROTOCOL_DEFAULT_PORTS[protocol] ?? 5005;
}

/** Check whether a host refers to the local machine */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") {
    return true;
  }
  if (normalized === "127.0.0.1" || normalized === "0.0.0.0" || normalized === "::" || normalized === "[::]") {
    return true;
  }
  if (normalized.startsWith("127.")) {
    return true;
  }
  return false;
}

/** Split a host:port endpoint, accepting bracketed IPv6 */
export function parseAttachEndpoint(endpoint: string): { host: string; port: number } {
  const raw = endpoint.trim();
  if (raw.length === 0) {
    throw new Error("Invalid --attach format. Use host:port (e.g., 192.168.1.100:5005 or [::1]:5005)");
  }
  let hostPart: string | undefined;
  let portPart: string | undefined;
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close < 0) {
      throw new Error("Invalid --attach format. Use host:port (e.g., 192.168.1.100:5005 or [::1]:5005)");
    }
    hostPart = raw.slice(1, close);
    const rest = raw.slice(close + 1);
    if (!rest.startsWith(":")) {
      throw new Error("Invalid --attach format. Use host:port (e.g., 192.168.1.100:5005 or [::1]:5005)");
    }
    portPart = rest.slice(1);
  } else {
    const lastColon = raw.lastIndexOf(":");
    if (lastColon < 0) {
      throw new Error("Invalid --attach format. Use host:port (e.g., 192.168.1.100:5005 or [::1]:5005)");
    }
    hostPart = raw.slice(0, lastColon);
    portPart = raw.slice(lastColon + 1);
  }
  if (hostPart === undefined || hostPart.length === 0 || portPart === undefined || portPart.length === 0) {
    throw new Error("Invalid --attach format. Use host:port (e.g., 192.168.1.100:5005 or [::1]:5005)");
  }
  const port = Number.parseInt(portPart, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port in --attach endpoint: '${portPart}'`);
  }
  return { host: hostPart, port };
}

/** Remote to local path prefix mapping */
export type SourceMap = Record<string, string>;

/** Parse one remote=local mapping pair */
export function parseSourceMapPair(raw: string): { remote: string; local: string } {
  const eq = raw.indexOf("=");
  if (eq <= 0 || eq === raw.length - 1) {
    throw new Error(`Invalid --source-map format '${raw}'. Use remote=local (e.g., /remote/app=/local/app)`);
  }
  const remote = raw.slice(0, eq).trim();
  const local = raw.slice(eq + 1).trim();
  if (remote.length === 0 || local.length === 0) {
    throw new Error(`Invalid --source-map format '${raw}'. Use remote=local (e.g., /remote/app=/local/app)`);
  }
  return { remote, local };
}

/** Merge repeated remote=local pairs into a mapping table */
export function normalizeSourceMap(pairs: string[] | undefined): SourceMap | undefined {
  if (pairs === undefined || pairs.length === 0) {
    return undefined;
  }
  const mapped: SourceMap = {};
  for (const raw of pairs) {
    const { remote, local } = parseSourceMapPair(raw);
    mapped[remote] = local;
  }
  return mapped;
}

/** Map a remote file path to its local counterpart for display */
export function mapRemotePathToLocal(remotePath: string, sourceMap?: SourceMap): string {
  if (sourceMap === undefined || remotePath.length === 0) {
    return remotePath;
  }
  let best: string | undefined;
  for (const remote of Object.keys(sourceMap)) {
    if (remote.length === 0) {
      continue;
    }
    if (remotePath === remote || remotePath.startsWith(remote.endsWith("/") ? remote : `${remote}/`)) {
      if (best === undefined || remote.length > best.length) {
        best = remote;
      }
    }
  }
  if (best === undefined) {
    return remotePath;
  }
  const local = sourceMap[best] ?? best;
  return `${local}${remotePath.slice(best.length)}`;
}

/** Map a local file path to its remote counterpart for breakpoint setup */
export function mapLocalPathToRemote(localPath: string, sourceMap?: SourceMap): string {
  if (sourceMap === undefined || localPath.length === 0) {
    return localPath;
  }
  let best: string | undefined;
  for (const remote of Object.keys(sourceMap)) {
    const local = sourceMap[remote];
    if (local === undefined || local.length === 0) {
      continue;
    }
    if (localPath === local || localPath.startsWith(local.endsWith("/") ? local : `${local}/`)) {
      if (best === undefined || local.length > (sourceMap[best]?.length ?? 0)) {
        best = remote;
      }
    }
  }
  if (best === undefined) {
    return localPath;
  }
  const local = sourceMap[best] ?? best;
  return `${best}${localPath.slice(local.length)}`;
}

/** Map a breakpoint location to its remote form, preserving the line suffix */
export function mapBreakpointLocationToRemote(location: string, sourceMap?: SourceMap): string {
  if (sourceMap === undefined || location.length === 0) {
    return location;
  }
  const trailingLine = /:(\d+)$/.exec(location);
  const filePart = trailingLine ? location.slice(0, trailingLine.index) : location;
  const suffix = trailingLine ? trailingLine[0] : "";
  const mapped = mapLocalPathToRemote(filePart, sourceMap);
  if (mapped === filePart) {
    return location;
  }
  return `${mapped}${suffix}`;
}

/** Read the source mapping table carried by a debug config */
export function sourceMapFromConfig(config: Record<string, unknown>): SourceMap | undefined {
  const value = config["sourceMap"];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const mapped: SourceMap = {};
  for (const [remote, local] of Object.entries(value as Record<string, unknown>)) {
    if (typeof local === "string" && remote.length > 0 && local.length > 0) {
      mapped[remote] = local;
    }
  }
  return Object.keys(mapped).length > 0 ? mapped : undefined;
}

/** Output configuration schema */
export const OutputConfigSchema = z.object({
  format: z.enum(["text", "json", "table"]).default("text"),
  color: z.boolean().default(true),
});

/** Output configuration type */
export type OutputConfig = z.infer<typeof OutputConfigSchema>;

/** Selectable auto-context sections shared by the `[view]` config and CLI */
export const VIEW_CONTEXT_FIELDS = [
  "thread",
  "location",
  "source",
  "locals",
  "stack",
  "output",
  "threads",
  "breakpoints",
] as const;

/**
 * View configuration schema (`[view]` in config.toml).
 *
 * Supplies defaults for the auto-context view knobs. CLI flags and the
 * `--view <preset>` shortcut override these values.
 */
export const ViewConfigSchema = z.object({
  fields: z.array(z.enum(VIEW_CONTEXT_FIELDS)).optional(),
  stackLimit: z.number().int().nonnegative().optional(),
  localsLimit: z.number().int().nonnegative().optional(),
  threadsLimit: z.number().int().nonnegative().optional(),
  sourceLimit: z.number().int().nonnegative().optional(),
  outputLimit: z.number().int().nonnegative().optional(),
  maxValueLength: z.number().int().nonnegative().optional(),
  maxArrayPreview: z.number().int().nonnegative().optional(),
  filter: z.string().optional(),
  lines: z.number().int().positive().optional(),
}).default({});

/** View configuration type */
export type ViewConfig = z.infer<typeof ViewConfigSchema>;

/** Monitor configuration schema */
export const MonitorConfigSchema = z.object({
  enabled: z.boolean().default(false),
  interval: z.number().int().positive().default(1000),
  timeout: z.number().int().positive().default(60000),
});

/** Monitor configuration type */
export type MonitorConfig = z.infer<typeof MonitorConfigSchema>;

/** Performance analysis configuration schema */
export const PerfConfigSchema = z.object({
  /** Per-tool executable overrides */
  toolPaths: z.record(z.string(), z.string()).default({}),
  /** JDK root; auto-detected when omitted */
  jdkHome: z.string().optional(),
  /** Default Go pprof endpoint */
  goPprofEndpoint: z.string().optional(),
  /** Node inspector port used by CDP */
  nodeInspectorPort: z.number().int().positive().default(9229),
  /** Default command timeout in milliseconds */
  timeout: z.number().int().positive().default(30000),
  /** Sampling interval in milliseconds */
  sampleInterval: z.number().int().positive().default(1000),
  /** Output directory for dumps, profiles and reports */
  outputDir: z.string().default("."),
  /** Directory for stored perf runs (history, reports, bundles) */
  storageDir: z.string().default(".dap/perf"),
  /** Allow STW / dump-style commands (requires explicit --yes in CLI) */
  allowDestructive: z.boolean().default(false),
  /** Maximum captured bytes per command stream */
  maxOutputBytes: z.number().int().positive().default(16 * 1024 * 1024),
  /** Keep temporary artifacts instead of cleaning them up */
  keepArtifacts: z.boolean().default(false),
  /** Redact paths, users and credentials in reports */
  redact: z.boolean().default(true),
  /** JMX / JFR streaming endpoint for remote JVMs */
  jmxEndpoint: z.string().optional(),
  /** debuginfod server URL for system-library symbols (empty disables network lookup) */
  debuginfodUrl: z.string().optional(),
  /** dotnet-monitor HTTP endpoint for .NET targets */
  dotnetMonitorEndpoint: z.string().optional(),
  /** Ruby attach sampler preference */
  rubySampler: z.enum(["rbspy", "stackprof"]).optional(),
  /** Allow executing tools through the daemon */
  useDaemon: z.boolean().default(true),
});

/** Performance analysis configuration type */
export type PerfConfig = z.infer<typeof PerfConfigSchema>;

/** Full application configuration schema */
export const AppConfigSchema = z.object({
  // Connection settings
  connection: DebugConfigSchema,
  // Output settings
  output: OutputConfigSchema,
  // Auto-context view defaults
  view: ViewConfigSchema,
  // Monitor settings
  monitor: MonitorConfigSchema,
  // Debug settings
  verbose: z.boolean().default(false),
  // Plugin-specific settings
  plugins: z.record(z.string(), z.unknown()).default({}),
});

/** Full application configuration type */
export type AppConfig = z.infer<typeof AppConfigSchema>;

/** Profile configuration schema */
export const ProfileSchema = z.object({
  name: z.string().min(1),
  config: AppConfigSchema,
});

/** Profile configuration type */
export type Profile = z.infer<typeof ProfileSchema>;

/** Global configuration schema (for config file) */
export const GlobalConfigSchema = z.object({
  defaults: AppConfigSchema,
  profiles: z.array(ProfileSchema).default([]),
  plugins: z.record(z.string(), z.unknown()).default({}),
});

/** Global configuration type */
export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;

/**
 * Create default configuration
 */
export function createDefaultConfig(): AppConfig {
  return {
    connection: {
      protocol: "jdwp",
      host: "127.0.0.1",
      port: 5005,
      timeout: 30000,
    },
    output: {
      format: "text",
      color: true,
    },
    view: {},
    monitor: {
      enabled: false,
      interval: 1000,
      timeout: 60000,
    },
    verbose: false,
    plugins: {},
  };
}
