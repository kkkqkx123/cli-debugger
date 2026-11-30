/**
 * Daemon-backed command runner
 *
 * Executes perf tools on the daemon host so targets that live in another
 * process namespace or on another machine are analysed in place.
 */

import path from "node:path";
import type {
  AsyncCommandHandle,
  CommandRunOptions,
  ExternalCommandRunner,
} from "./runner.js";
import type { CommandResult } from "./types.js";

/** Minimal IPC client contract used by the runner */
export interface PerfIpcClient {
  request(command: string, params?: Record<string, unknown>): Promise<unknown>;
}

/** Command runner that proxies execution to the daemon */
export class DaemonCommandRunner implements ExternalCommandRunner {
  private readonly client: PerfIpcClient;
  private readonly command: string;

  constructor(client: PerfIpcClient, command = "perfRun") {
    this.client = client;
    this.command = command;
  }

  async run(
    executable: string,
    args: string[],
    options: CommandRunOptions = {},
  ): Promise<CommandResult> {
    const result = await this.client.request(this.command, {
      tool: path.basename(executable),
      args,
      options: {
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
        ...(options.maxOutputBytes === undefined
          ? {}
          : { maxOutputBytes: options.maxOutputBytes }),
        ...(options.rawArgs === undefined ? {} : { rawArgs: options.rawArgs }),
        ...(options.allowDestructive === undefined
          ? {}
          : { allowDestructive: options.allowDestructive }),
      },
    });
    return result as CommandResult;
  }

  async runAsync(
    executable: string,
    args: string[],
    options: CommandRunOptions = {},
  ): Promise<AsyncCommandHandle> {
    let cancelled = false;
    const pending = this.run(executable, args, options);
    return {
      cancel: async (): Promise<void> => {
        cancelled = true;
      },
      wait: async (): Promise<CommandResult> => {
        const result = await pending;
        if (cancelled) {
          return { ...result, exitCode: 130 };
        }
        return result;
      },
    };
  }

  /** Resolve a target on the daemon host */
  async resolveTarget(
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.client.request("perfResolveTarget", params);
  }

  /** Pull a remote artifact (hprof / jfr / pprof / perf.data) by path */
  async pullArtifact(remotePath: string, maxBytes = 32 * 1024 * 1024): Promise<{ path: string; bytes: number; base64: string }> {
    const result = (await this.client.request("perfArtifact", {
      path: remotePath,
      maxBytes,
    })) as { path: string; bytes: number; base64: string };
    return result;
  }

  async readFile(remotePath: string): Promise<Buffer> {
    const artifact = await this.pullArtifact(remotePath);
    return Buffer.from(artifact.base64, "base64");
  }
}

/** Check whether a value looks like a daemon IPC client */
export function isPerfIpcClient(value: unknown): value is PerfIpcClient {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PerfIpcClient).request === "function"
  );
}
