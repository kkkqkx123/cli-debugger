/**
 * GcMonitor — jstat continuous sampling
 *
 * Mirrors the Poller interval/timeout/abort semantics without modifying the
 * shared monitor implementation. Sampling runs jstat in column mode
 * (`jstat -gc -t <pid> <intervalMs> <count>`) and falls back to repeated
 * single samples when the tool does not accept a count argument.
 */

import type { PerfConfig } from "../../types/config.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { parseJstatGc, summarizeGcSamples } from "../parsers/jvm/jstat.js";
import { ensureJvmTarget, runJdkTool, runJstatRemote } from "../tools/jdk.js";
import type { ExternalCommandRunner } from "../runners/runner.js";
import type { GcSample, GcStats, PerfTarget } from "../types/index.js";

/** Options for GcMonitor */
export interface GcMonitorOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for continuous sampling */
export interface GcSampleOptions {
  intervalMs?: number;
  durationMs?: number;
  timeout?: number;
  onSample?: (sample: GcSample) => void;
}

/** Remote jstatd endpoint for sampling without local Attach */
export interface GcRemoteTarget {
  host: string;
  port?: number;
  vmid: number;
}

/** JVM GC sampling backed by jstat -gc */
export class GcMonitor {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;
  private cancelled = false;

  constructor(options: GcMonitorOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  /** Cancel an in-flight sample() call */
  cancel(): void {
    this.cancelled = true;
  }

  /**
   * Continuous sampling through a jstatd registry (`jstat -gc vmid@host`).
   * The query travels over RMI, so no local Attach capability is needed
   * and the target JVM may live on another host or in a container.
   */
  async sampleRemote(
    remote: GcRemoteTarget,
    options: GcSampleOptions = {},
  ): Promise<GcStats> {
    this.cancelled = false;
    const intervalMs = options.intervalMs ?? this.config.sampleInterval ?? 1000;
    const durationMs = options.durationMs ?? 10000;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid GC sample interval: ${String(intervalMs)}`,
        ["Provide a positive intervalMs in milliseconds."],
      );
    }
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid GC sample duration: ${String(durationMs)}`,
        ["Provide a positive durationMs in milliseconds."],
      );
    }
    const count = Math.max(1, Math.floor(durationMs / intervalMs));
    const timeout = options.timeout ?? this.config.timeout ?? 30000;
    const toolOptions = {
      timeout,
      ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
      ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
    };
    const collected: GcSample[] = [];
    try {
      const result = await runJstatRemote(remote.vmid, remote.host, {
        ...toolOptions,
        ...(remote.port === undefined ? {} : { port: remote.port }),
        args: [String(intervalMs), String(count)],
      });
      if (result.exitCode !== 0) {
        throw new PerfError(
          PerfErrorCode.AttachFailed,
          `jstatd query failed: ${result.stderr.trim().split("\n").slice(0, 3).join(" ")}`,
          [
            "Verify jstatd runs on the target host and the RMI port is reachable.",
            "Check the VM id with jps on the target host.",
          ],
        );
      }
      for (const sample of parseJstatGc(result.stdout)) {
        if (this.cancelled) {
          break;
        }
        collected.push(sample);
        options.onSample?.(sample);
      }
    } catch (error) {
      if (this.cancelled) {
        throw new PerfError(
          PerfErrorCode.CommandCancelled,
          "GC sampling was cancelled",
          ["Restart sampling with a shorter duration if needed."],
        );
      }
      if (error instanceof PerfError && error.code === PerfErrorCode.AttachFailed) {
        throw error;
      }
      return this.sampleRemoteByPolling(remote, options, count, intervalMs);
    }
    if (collected.length === 0) {
      if (this.cancelled) {
        throw new PerfError(
          PerfErrorCode.CommandCancelled,
          "GC sampling was cancelled",
          ["Restart sampling with a shorter duration if needed."],
        );
      }
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "jstatd returned no GC samples",
        ["Verify the VM id and that jstatd exposes the target JVM."],
      );
    }
    return summarizeGcSamples(collected);
  }

  private async sampleRemoteByPolling(
    remote: GcRemoteTarget,
    options: GcSampleOptions,
    count: number,
    intervalMs: number,
  ): Promise<GcStats> {
    const collected: GcSample[] = [];
    for (let index = 0; index < count; index += 1) {
      if (this.cancelled) {
        break;
      }
      const result = await runJstatRemote(remote.vmid, remote.host, {
        timeout: options.timeout ?? this.config.timeout ?? 30000,
        ...(this.config.jdkHome === undefined ? {} : { jdkHome: this.config.jdkHome }),
        ...(this.config.toolPaths === undefined ? {} : { toolPaths: this.config.toolPaths }),
        ...(remote.port === undefined ? {} : { port: remote.port }),
      });
      const samples = parseJstatGc(result.stdout);
      const sample = samples[0];
      if (sample === undefined) {
        throw new PerfError(
          PerfErrorCode.OutputParseError,
          "jstatd returned no GC samples",
          ["Verify the VM id and that jstatd exposes the target JVM."],
        );
      }
      collected.push(sample);
      options.onSample?.(sample);
      if (index + 1 < count && intervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    if (collected.length === 0) {
      throw new PerfError(
        PerfErrorCode.CommandCancelled,
        "GC sampling was cancelled",
        ["Restart sampling with a shorter duration if needed."],
      );
    }
    return summarizeGcSamples(collected);
  }

  private baseToolOptions(extra?: {
    timeout?: number;
    maxOutputBytes?: number;
  }): {
    timeout?: number;
    maxOutputBytes?: number;
    jdkHome?: string;
    toolPaths?: Record<string, string>;
  } {
    return {
      ...((extra?.timeout ?? this.config.timeout === undefined)
        ? {}
        : { timeout: extra?.timeout ?? this.config.timeout }),
      ...((extra?.maxOutputBytes ?? this.config.maxOutputBytes === undefined)
        ? {}
        : {
            maxOutputBytes: extra?.maxOutputBytes ?? this.config.maxOutputBytes,
          }),
      ...(this.config.jdkHome === undefined
        ? {}
        : { jdkHome: this.config.jdkHome }),
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
      ...(this.runner === undefined ? {} : { runner: this.runner }),
    };
  }

  /** Single jstat -gc -t sample */
  async sampleOnce(target: PerfTarget): Promise<GcSample> {
    ensureJvmTarget(target);
    const result = await runJdkTool(
      "jstat",
      target,
      ["-gc", "-t", String(target.pid)],
      { ...this.baseToolOptions({}) },
    );
    const samples = parseJstatGc(result.stdout);
    const sample = samples[0];
    if (sample === undefined) {
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "jstat returned no GC samples",
        ["Verify the target is a running JVM."],
      );
    }
    return sample;
  }

  /**
   * Continuous sampling over a duration.
   * Emits each sample through onSample and returns aggregated statistics.
   */
  async sample(
    target: PerfTarget,
    options: GcSampleOptions = {},
  ): Promise<GcStats> {
    ensureJvmTarget(target);
    this.cancelled = false;
    const intervalMs = options.intervalMs ?? this.config.sampleInterval ?? 1000;
    const durationMs = options.durationMs ?? 10000;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid GC sample interval: ${String(intervalMs)}`,
        ["Provide a positive intervalMs in milliseconds."],
      );
    }
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new PerfError(
        PerfErrorCode.InvalidInput,
        `Invalid GC sample duration: ${String(durationMs)}`,
        ["Provide a positive durationMs in milliseconds."],
      );
    }
    const count = Math.max(1, Math.floor(durationMs / intervalMs));
    const timeout = options.timeout ?? this.config.timeout ?? 30000;

    const collected: GcSample[] = [];
    try {
      const result = await runJdkTool(
        "jstat",
        target,
        ["-gc", "-t", String(target.pid), String(intervalMs), String(count)],
        { ...this.baseToolOptions({ timeout }) },
      );
      for (const sample of parseJstatGc(result.stdout)) {
        if (this.cancelled) {
          break;
        }
        collected.push(sample);
        options.onSample?.(sample);
      }
    } catch (error) {
      if (this.cancelled) {
        throw new PerfError(
          PerfErrorCode.CommandCancelled,
          "GC sampling was cancelled",
          ["Restart sampling with a shorter duration if needed."],
        );
      }
      // Fall back to repeated single samples when column mode fails
      if (
        error instanceof PerfError &&
        (error.code === PerfErrorCode.CommandFailed ||
          error.code === PerfErrorCode.AttachFailed)
      ) {
        return this.sampleByPolling(target, options, count, intervalMs);
      }
      throw error;
    }
    if (collected.length === 0) {
      if (this.cancelled) {
        throw new PerfError(
          PerfErrorCode.CommandCancelled,
          "GC sampling was cancelled",
          ["Restart sampling with a shorter duration if needed."],
        );
      }
      throw new PerfError(
        PerfErrorCode.OutputParseError,
        "jstat returned no GC samples",
        ["Verify the target is a running JVM."],
      );
    }
    return summarizeGcSamples(collected);
  }

  private async sampleByPolling(
    target: PerfTarget,
    options: GcSampleOptions,
    count: number,
    intervalMs: number,
  ): Promise<GcStats> {
    const collected: GcSample[] = [];
    for (let index = 0; index < count; index += 1) {
      if (this.cancelled) {
        break;
      }
      const sample = await this.sampleOnce(target);
      collected.push(sample);
      options.onSample?.(sample);
      if (index + 1 < count && intervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    if (collected.length === 0) {
      throw new PerfError(
        PerfErrorCode.CommandCancelled,
        "GC sampling was cancelled",
        ["Restart sampling with a shorter duration if needed."],
      );
    }
    return summarizeGcSamples(collected);
  }
}
