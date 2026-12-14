/**
 * NativeProfiler collaborator: ValgrindOps
 */

import type { NativeContext } from "./context.js";
import { resolveExecutable } from "../../runners/executable.js";
import { parseCachegrind } from "../../parsers/native/cachegrind.js";
import { parseCallgrind } from "../../parsers/native/callgrind.js";
import { parseHelgrind } from "../../parsers/native/helgrind.js";
import {
  runCachegrind,
  runCallgrind,
  runHelgrind,
} from "../../tools/valgrind.js";
import type { CallProfile, LockProfile } from "../../types/index.js";

export class ValgrindOps {
  constructor(private readonly ctx: NativeContext) {}

  async cachegrind(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<CallProfile & { cacheMissRate: number }> {
    const { file } = await runCachegrind(command, {
      timeout: this.ctx.timeoutFor(options.timeout),
      ...(options.outputFile === undefined
        ? {}
        : { outputFile: options.outputFile }),
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
    });
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const annotate =
      resolveExecutable("cg_annotate", {
        ...(this.ctx.toolPaths() === undefined
          ? {}
          : { toolPaths: this.ctx.toolPaths() }),
        ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
      }) ?? "cg_annotate";
    const runner = this.ctx.runner ?? new LocalCommandRunner();
    const result = await runner.run(annotate, [file], {
      timeout: this.ctx.timeoutFor(options.timeout),
      rawArgs: true,
    });
    return parseCachegrind(`${result.stdout}\n${result.stderr}`);
  }

  /** Function-level call profile via valgrind callgrind */

  async callgrind(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<CallProfile> {
    const { file } = await runCallgrind(command, {
      timeout: this.ctx.timeoutFor(options.timeout),
      ...(options.outputFile === undefined
        ? {}
        : { outputFile: options.outputFile }),
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
      ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
    });
    const annotate =
      resolveExecutable("callgrind_annotate", {
        ...(this.ctx.toolPaths() === undefined
          ? {}
          : { toolPaths: this.ctx.toolPaths() }),
        ...(this.ctx.runner === undefined ? {} : { runner: this.ctx.runner }),
      }) ?? "callgrind_annotate";
    const { LocalCommandRunner } = await import("../../runners/runner.js");
    const runner = this.ctx.runner ?? new LocalCommandRunner();
    const result = await runner.run(annotate, ["--auto=yes", file], {
      timeout: this.ctx.timeoutFor(options.timeout),
      rawArgs: true,
    });
    return parseCallgrind(`${result.stdout}\n${result.stderr}`);
  }

  /** Race and lock-order detection via helgrind */

  async helgrind(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<LockProfile> {
    const result = await runHelgrind(command, {
      variant: "helgrind",
      timeout: this.ctx.timeoutFor(options.timeout),
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
    });
    void options.outputFile;
    return parseHelgrind(`${result.stdout}\n${result.stderr}`, {
      tool: "helgrind",
    });
  }

  /** Race and lock-order detection via drd */

  async drd(
    command: string[],
    options: { outputFile?: string; timeout?: number } = {},
  ): Promise<LockProfile> {
    const result = await runHelgrind(command, {
      variant: "drd",
      timeout: this.ctx.timeoutFor(options.timeout),
      ...(this.ctx.toolPaths() === undefined
        ? {}
        : { toolPaths: this.ctx.toolPaths() }),
    });
    void options.outputFile;
    return parseHelgrind(`${result.stdout}\n${result.stderr}`, { tool: "drd" });
  }

  /** False-sharing analysis via `perf c2c record` plus textual report */
}
