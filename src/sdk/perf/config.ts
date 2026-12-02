/**
 * SDK perf configuration builder
 *
 * Fluent construction of PerfConfig with runtime presets.
 */

import { PerfConfigSchema } from "../../types/config.js";
import type { PerfConfig } from "../../types/config.js";
import { PerfPresets } from "../../perf/presets.js";

/** Runtime preset names supported by the builder */
export type PerfPresetName = keyof typeof PerfPresets;

/**
 * Fluent builder for performance analysis configuration.
 */
export class PerfConfigBuilder {
  private partial: Partial<PerfConfig> = {};

  /** Apply a runtime preset as the base */
  preset(name: PerfPresetName): this {
    this.partial = { ...PerfPresets[name], ...this.partial };
    return this;
  }

  /** Set a single tool executable override */
  toolPath(name: string, path: string): this {
    this.partial.toolPaths = { ...this.partial.toolPaths, [name]: path };
    return this;
  }

  /** Replace all tool executable overrides */
  toolPaths(paths: Record<string, string>): this {
    this.partial.toolPaths = { ...paths };
    return this;
  }

  /** Set the JDK home used for version-matched JDK tools */
  jdkHome(path: string): this {
    this.partial.jdkHome = path;
    return this;
  }

  /** Set the default Go pprof endpoint */
  goPprofEndpoint(endpoint: string): this {
    this.partial.goPprofEndpoint = endpoint;
    return this;
  }

  /** Set the Node inspector port used by CDP */
  nodeInspectorPort(port: number): this {
    this.partial.nodeInspectorPort = port;
    return this;
  }

  /** Set the default command timeout in milliseconds */
  timeout(ms: number): this {
    this.partial.timeout = ms;
    return this;
  }

  /** Set the sampling interval in milliseconds */
  sampleInterval(ms: number): this {
    this.partial.sampleInterval = ms;
    return this;
  }

  /** Set the output directory for dumps, profiles and reports */
  outputDir(dir: string): this {
    this.partial.outputDir = dir;
    return this;
  }

  /** Set the directory for stored perf runs */
  storageDir(dir: string): this {
    this.partial.storageDir = dir;
    return this;
  }

  /** Allow STW or dump-style commands */
  allowDestructive(allow = true): this {
    this.partial.allowDestructive = allow;
    return this;
  }

  /** Set maximum captured bytes per command stream */
  maxOutputBytes(bytes: number): this {
    this.partial.maxOutputBytes = bytes;
    return this;
  }

  /** Keep temporary artifacts instead of cleaning them up */
  keepArtifacts(keep = true): this {
    this.partial.keepArtifacts = keep;
    return this;
  }

  /** Redact paths, users and credentials in reports */
  redact(redact: boolean): this {
    this.partial.redact = redact;
    return this;
  }

  /** Set the JMX or JFR streaming endpoint for remote JVMs */
  jmxEndpoint(endpoint: string): this {
    this.partial.jmxEndpoint = endpoint;
    return this;
  }

  /** Set the debuginfod server URL for system-library symbols */
  debuginfodUrl(url: string): this {
    this.partial.debuginfodUrl = url;
    return this;
  }

  /** Set the dotnet-monitor HTTP endpoint */
  dotnetMonitorEndpoint(endpoint: string): this {
    this.partial.dotnetMonitorEndpoint = endpoint;
    return this;
  }

  /** Select the Ruby attach sampler */
  rubySampler(sampler: "rbspy" | "stackprof"): this {
    this.partial.rubySampler = sampler;
    return this;
  }

  /** Allow executing tools through the daemon */
  useDaemon(use = true): this {
    this.partial.useDaemon = use;
    return this;
  }

  /** Build and validate the configuration */
  build(): PerfConfig {
    return PerfConfigSchema.parse(this.partial);
  }

  /** Create a builder */
  static create(): PerfConfigBuilder {
    return new PerfConfigBuilder();
  }
}
