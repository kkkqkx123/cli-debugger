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
  timeout: z.number().int().positive().default(30000),
}).passthrough();

/** Debug connection configuration type */
export type DebugConfig = z.infer<typeof DebugConfigSchema>;
/** Partial debug configuration (for external API calls) */
export type PartialDebugConfig = Partial<DebugConfig>;

/** Output configuration schema */
export const OutputConfigSchema = z.object({
  format: z.enum(["text", "json", "table"]).default("text"),
  color: z.boolean().default(true),
});

/** Output configuration type */
export type OutputConfig = z.infer<typeof OutputConfigSchema>;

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
    monitor: {
      enabled: false,
      interval: 1000,
      timeout: 60000,
    },
    verbose: false,
    plugins: {},
  };
}
