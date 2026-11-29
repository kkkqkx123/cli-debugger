/**
 * Daemon-backed command runner
 *
 * Executes perf tools on the daemon host so targets that live in another
 * process namespace or on another machine are analysed in place.
 */

import { PerfError, PerfErrorCode } from "./errors.js";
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
      tool: executable,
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
    _executable: string,
    _args: string[],
    _options: CommandRunOptions = {},
  ): Promise<AsyncCommandHandle> {
    throw new PerfError(
      PerfErrorCode.NotImplemented,
      "DaemonCommandRunner does not support long-running commands yet",
      ["Use a local target for continuous sampling, or wait for Phase 2."],
    );
  }
}