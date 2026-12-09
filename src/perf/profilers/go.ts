/**
 * GoProfiler — Go pprof analysis over net/http/pprof
 *
 * All profile data is fetched over HTTP, so local attach privileges are
 * unnecessary and remote targets work as long as the pprof endpoint is
 * reachable. Rendering uses the local `go tool pprof` binary when a top
 * view is requested.
 */

import type { PerfConfig } from "../../types/config.js";
import { PerfError, PerfErrorCode } from "../errors.js";
import { parseGoroutineDump } from "../parsers/go/goroutine.js";
import { parsePprofTop } from "../parsers/go/pprof.js";
import {
  ensurePprofTarget,
  fetchPprofProfile,
  fetchPprofText,
  probePprofEndpoint,
  renderPprofTop,
  resolvePprofEndpoint,
} from "../tools/go-pprof.js";
import type { GoProfile, GoroutineDump, PerfTarget } from "../types/index.js";
import type { ExternalCommandRunner } from "../runners/runner.js";

/** Options for GoProfiler */
export interface GoProfilerOptions {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}

/** Options for profile collection */
export interface GoProfileOptions {
  durationMs?: number;
  top?: number;
  timeout?: number;
  endpoint?: string;
}

/** Options for heap collection */
export interface GoHeapOptions {
  sample?: "inuse" | "alloc";
  top?: number;
  timeout?: number;
  endpoint?: string;
}

/** Go performance analysis backed by net/http/pprof */
export class GoProfiler {
  private readonly config: Partial<PerfConfig>;
  private readonly runner: ExternalCommandRunner | undefined;

  constructor(options: GoProfilerOptions = {}) {
    this.config = options.config ?? {};
    this.runner = options.runner;
  }

  private endpointFor(target: PerfTarget, explicit?: string): string {
    return resolvePprofEndpoint(target, {
      ...(explicit === undefined ? {} : { endpoint: explicit }),
      ...(this.config.toolPaths === undefined
        ? {}
        : { toolPaths: this.config.toolPaths }),
    });
  }

  private timeoutFor(explicit?: number): number {
    return explicit ?? this.config.timeout ?? 30000;
  }

  /** Probe whether the target exposes a pprof HTTP endpoint */
  async detect(
    target: PerfTarget,
    options: { endpoint?: string; timeout?: number } = {},
  ): Promise<{ endpoint: string; enabled: boolean; profiles: string[] }> {
    const endpoint = this.endpointFor(target, options.endpoint);
    const enabled = await probePprofEndpoint(endpoint, options.timeout ?? 5000);
    return {
      endpoint,
      enabled,
      profiles: enabled
        ? ["profile", "heap", "goroutine", "block", "mutex"]
        : [],
    };
  }

  /** CPU profile via /debug/pprof/profile?seconds=N */
  async cpu(
    target: PerfTarget,
    options: GoProfileOptions = {},
  ): Promise<GoProfile> {
    ensurePprofTarget(target);
    const durationSecs = Math.max(
      1,
      Math.round((options.durationMs ?? 5000) / 1000),
    );
    const endpoint = this.endpointFor(target, options.endpoint);
    const { file } = await fetchPprofProfile(
      endpoint,
      `profile?seconds=${durationSecs}`,
      { timeout: this.timeoutFor(options.timeout) + durationSecs * 1000 },
    );
    return this.renderFetched(file, "cpu", options, durationSecs * 1000);
  }

  /** Heap analysis via /debug/pprof/heap */
  async heap(
    target: PerfTarget,
    options: GoHeapOptions = {},
  ): Promise<GoProfile> {
    ensurePprofTarget(target);
    const endpoint = this.endpointFor(target, options.endpoint);
    const { file } = await fetchPprofProfile(endpoint, "heap", {
      timeout: this.timeoutFor(options.timeout),
    });
    void options.sample;
    return this.renderFetched(
      file,
      "heap",
      { top: options.top, timeout: options.timeout },
      0,
    );
  }

  /** Goroutine dump via /debug/pprof/goroutine?debug=1 */
  async goroutine(
    target: PerfTarget,
    options: { endpoint?: string; timeout?: number } = {},
  ): Promise<GoroutineDump> {
    ensurePprofTarget(target);
    const endpoint = this.endpointFor(target, options.endpoint);
    const text = await fetchPprofText(endpoint, "goroutine?debug=1", {
      timeout: this.timeoutFor(options.timeout),
    });
    return parseGoroutineDump(text);
  }

  /** Blocking profile via /debug/pprof/block */
  async block(
    target: PerfTarget,
    options: GoProfileOptions = {},
  ): Promise<GoProfile> {
    ensurePprofTarget(target);
    const endpoint = this.endpointFor(target, options.endpoint);
    const { file } = await fetchPprofProfile(endpoint, "block", {
      timeout: this.timeoutFor(options.timeout),
    });
    return this.renderFetched(file, "block", options, 0);
  }

  /** Mutex profile via /debug/pprof/mutex */
  async mutex(
    target: PerfTarget,
    options: GoProfileOptions = {},
  ): Promise<GoProfile> {
    ensurePprofTarget(target);
    const endpoint = this.endpointFor(target, options.endpoint);
    const { file } = await fetchPprofProfile(endpoint, "mutex", {
      timeout: this.timeoutFor(options.timeout),
    });
    return this.renderFetched(file, "mutex", options, 0);
  }

  /** Export folded stacks for flame graphs */
  foldedStacks(profile: GoProfile): string {
    return profile.foldedStacks.join("\n");
  }

  private async renderFetched(
    file: string,
    kind: GoProfile["kind"],
    options: { top?: number; timeout?: number },
    durationMs: number,
  ): Promise<GoProfile> {
    let top: string;
    try {
      top = await renderPprofTop(file, {
        top: options.top ?? 20,
        timeout: this.timeoutFor(options.timeout),
        ...(this.config.toolPaths === undefined
          ? {}
          : { toolPaths: this.config.toolPaths }),
        ...(this.runner === undefined ? {} : { runner: this.runner }),
      });
    } catch (error) {
      if (
        error instanceof PerfError &&
        error.code === PerfErrorCode.ToolNotFound
      ) {
        throw error;
      }
      throw new PerfError(
        PerfErrorCode.CommandFailed,
        `Failed to render pprof profile: ${(error as Error).message}`,
        ["Install the Go toolchain to render profiles locally."],
        { cause: error },
      );
    }
    return parsePprofTop(top, {
      kind,
      durationMs,
      profileFile: file,
      top: options.top ?? 20,
    });
  }
}
