import type { Command } from "commander";
import { context } from "../context.js";
import { markDeprecatedAlias } from "../command-meta.js";
import { writeContext, writeError, writeMessage, writeResult, writeSuccess, writeSummary, writeTable, writeCliError } from "../formatter.js";
import { commandError, ErrorCodes } from "../../protocol/errors.js";

export function registerInspectionCommands(program: Command): void {
  const group = program
    .command("inspect")
    .description("Inspection: variable inspection plus frame/context/eval/threads/thread/info subcommands")
    .argument("[variable]", "Variable name to inspect (default action)")
    .option("--frame <index>", "Stack frame index");
  group.action(async (variable: string | undefined, options: { frame?: string }) => {
    if (variable === undefined) {
      writeError(
        "Specify a variable to inspect, or use a subcommand: frame, context, eval, threads, thread, info.",
        context.outputMode,
      );
      return;
    }
    await inspectVariable(variable, undefined, options);
  });

  // Canonical subcommands live on the `inspect` group.
  registerFrame(group, "inspect", false);
  registerContext(group, "inspect", false);
  registerEval(group, "inspect", false);
  registerThreads(group, "inspect", false);
  registerThread(group, "inspect", false);
  registerInfo(group, "inspect", false);

  // Former top-level commands remain as hidden compatibility aliases. The old
  // `inspect <variable>` form is served by the group action above.
  registerFrame(program, "inspect", true);
  registerContext(program, "inspect", true);
  registerEval(program, "inspect", true);
  registerThreads(program, "inspect", true);
  registerThread(program, "inspect", true);
  registerInfo(program, "inspect", true);
}

function registerFrame(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("frame")
    .description("Select the active stack frame (index, up, or down)")
    .argument("[target]", "Frame index, or 'up'/'down' to move relative")
    .argument("[thread-id]", "Thread ID (defaults to active thread)")
    .option("--up", "Move one frame up")
    .option("--down", "Move one frame down")
    .option("--index <n>", "Select an absolute frame index")
    .action(async (
      target: string | undefined,
      threadId: string | undefined,
      options: { up?: boolean; down?: boolean; index?: string },
    ) => {
      try {
        const flagCount = [options.up, options.down, options.index !== undefined].filter((flag) => flag === true).length;
        if (flagCount > 1) {
          writeError("Use only one of --up, --down or --index.", context.outputMode);
          return;
        }

        const client = context.requireClient();
        const tid = await context.resolveThreadId(threadId);
        const state = await context.loadSessionState();
        const current = state.activeFrameIndex;
        const frames = await client.stack(tid);
        let index: number;
        if (options.up === true) {
          index = current + 1;
        } else if (options.down === true) {
          index = Math.max(0, current - 1);
        } else if (options.index !== undefined) {
          index = parseInt(options.index, 10);
          if (isNaN(index) || index < 0) {
            writeError("Invalid --index. Use an integer >= 0.", context.outputMode);
            return;
          }
        } else if (target === "up") {
          index = current + 1;
        } else if (target === "down") {
          index = Math.max(0, current - 1);
        } else if (target !== undefined) {
          index = parseInt(target, 10);
          if (isNaN(index) || index < 0) {
            writeError("Invalid frame target. Use an index >= 0, 'up', 'down' or --up/--down/--index.", context.outputMode);
            return;
          }
        } else {
          writeError("Specify a frame index, or use --up, --down or --index.", context.outputMode);
          return;
        }
        if (frames.length === 0 || index >= frames.length) {
          writeError(
            `Frame index ${index} is out of range (0-${Math.max(0, frames.length - 1)}).`,
            context.outputMode,
          );
          return;
        }
        await context.saveSessionState({ activeFrameIndex: index });
        writeSuccess(`Active frame: ${index}`, context.outputMode);
        await context.emitAutoContext();
      } catch (err) {
        writeCliError(err, context.outputMode, "Frame switch failed");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}

function registerContext(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("context")
    .alias("c")
    .description("Show current debug context")
    .argument("[thread-id]", "Thread ID (defaults to active thread)")
    .option("-l, --lines <number>", "Number of source context lines")
    .addHelpText(
      "after",
      "\nGlobal view options (--view, --fields, --stack-limit, --locals-limit, --filter, --no-redact, --quiet) also apply.",
    )
    .action(async (threadId?: string, options?: { lines?: string }) => {
      try {
        const client = context.requireClient();
        const state = await context.loadSessionState();
        const tid = threadId ?? state.activeThreadId;

        if (!tid) {
          writeError("No thread available. Start a debug session first.", context.outputMode);
          return;
        }

        if (options?.lines) {
          context.contextLines = parseInt(options.lines, 10) || 5;
        }

        const ctx = await context.buildAutoContext(tid, {
          includeSource: true,
          includeLocals: true,
          includeStack: true,
        });

        try {
          ctx.breakpoints = await client.breakpoints();
        } catch {
          // Ignore
        }

        if (context.quiet) {
          writeSummary(ctx, context.outputMode);
          return;
        }

        writeContext(ctx, context.outputMode, context.viewOptions());
      } catch (err) {
        writeCliError(err, context.outputMode, "Context failed");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}

function registerEval(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("eval")
    .description("Evaluate an expression in the current context")
    .argument("<expression>", "Expression to evaluate")
    .argument("[thread-id]", "Thread ID (defaults to active thread)")
    .option("--frame <index>", "Stack frame index")
    .action(async (expression: string, threadId?: string, options?: { frame?: string }) => {
      try {
        const client = context.requireClient();
        const tid = await context.resolveThreadId(threadId);
        let frameIndex = (await context.loadSessionState()).activeFrameIndex;
        if (options?.frame !== undefined) {
          const parsed = parseInt(options.frame, 10);
          if (!Number.isInteger(parsed) || parsed < 0) {
            writeError("Invalid frame index. Use an integer >= 0.", context.outputMode);
            return;
          }
          frameIndex = parsed;
        }

        const extClient = context.sessionManager.getExtendedClient();
        if (extClient && typeof extClient.eval === "function") {
          const result = await extClient.eval(expression, tid, frameIndex);
          if (result.error) {
            writeError(`Eval error: ${result.error}`, context.outputMode);
          } else {
            writeResult("Result", result.value, context.outputMode);
            if (result.type) {
              writeResult("Type", result.type, context.outputMode);
            }
          }
        } else {
          writeMessage(`Expression evaluation not supported by this protocol. Showing locals:`, context.outputMode);
          try {
            const locals = await client.locals(tid, frameIndex);
            writeTable(
              ["Name", "Type", "Value"],
              locals.map((v) => [
                v.name,
                v.type,
                v.isNull ? "null" : String(v.value),
              ]),
              context.outputMode,
            );
          } catch {
            writeError("Cannot evaluate expression or read locals", context.outputMode);
          }
        }
      } catch (err) {
        writeCliError(err, context.outputMode, "Eval failed");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}

async function inspectVariable(
  variable: string,
  threadId: string | undefined,
  options: { frame?: string },
): Promise<void> {
  try {
    const client = context.requireClient();
    const tid = await context.resolveThreadId(threadId);
    let frameIndex = (await context.loadSessionState()).activeFrameIndex;
    if (options.frame !== undefined) {
      const parsed = parseInt(options.frame, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        writeError("Invalid frame index. Use an integer >= 0.", context.outputMode);
        return;
      }
      frameIndex = parsed;
    }

    const locals = await client.locals(tid, frameIndex);
    const varInfo = locals.find((v) => v.name === variable);

    if (varInfo) {
      writeTable(
        ["Property", "Value"],
        [
          ["Name", varInfo.name],
          ["Type", varInfo.type],
          ["Value", varInfo.isNull ? "null" : String(varInfo.value)],
          ["Primitive", varInfo.isPrimitive ? "Yes" : "No"],
          ["Null", varInfo.isNull ? "Yes" : "No"],
        ],
        context.outputMode,
      );
    } else {
      writeError(`Variable '${variable}' not found in current scope`, context.outputMode);
      writeMessage("Available variables:", context.outputMode);
      writeTable(
        ["Name", "Type", "Value"],
        locals.map((v) => [v.name, v.type, v.isNull ? "null" : String(v.value)]),
        context.outputMode,
      );
    }
  } catch (err) {
    writeCliError(err, context.outputMode, "Inspect failed");
  }
}

function registerThreads(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("threads")
    .description("List all threads")
    .action(async () => {
      try {
        const client = context.requireClient();
        const threads = await client.threads();
        if (threads.length === 0) {
          writeMessage("No threads", context.outputMode);
          return;
        }
        const limit = context.tableLimit;
        const pattern = context.tablePattern;
        writeTable(
          ["ID", "Name", "State", "Suspended", "Priority", "Daemon"],
          threads.map((t) => [
            t.id,
            t.name,
            t.state,
            t.isSuspended ? "Yes" : "No",
            String(t.priority),
            t.isDaemon ? "Yes" : "No",
          ]),
          context.outputMode,
          {
            ...(limit !== undefined ? { limit } : {}),
            ...(pattern !== undefined ? { pattern } : {}),
          },
        );
      } catch (err) {
        writeCliError(err, context.outputMode, "List threads failed");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}

function registerThread(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("thread")
    .description("Switch to a specific thread")
    .argument("<id>", "Thread ID")
    .action(async (id: string) => {
      try {
        const client = context.requireClient();
        const threads = await client.threads();
        const thread = threads.find((t) => t.id === id);
        if (!thread) {
          writeError(`Thread ${id} not found`, context.outputMode);
          return;
        }
        await context.saveSessionState({ activeThreadId: id });
        writeSuccess(`Switched to thread ${id}: ${thread.name}`, context.outputMode);
        await context.emitAutoContext(id);
      } catch (err) {
        writeCliError(err, context.outputMode, "Switch thread failed");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}

/** Resolve the extended client plus thread/frame for `info` subcommands */
async function resolveInfoContext(options: { thread?: string; frame?: string }): Promise<
  | { extClient: NonNullable<ReturnType<typeof context.sessionManager.getExtendedClient>>; tid: string; frameIndex: number }
  | undefined
> {
  const extClient = context.sessionManager.getExtendedClient();
  if (!extClient) {
    throw commandError(ErrorCodes.ResourceNotFound, "No active debug session.");
  }
  const tid = await context.resolveThreadId(options.thread);
  let frameIndex = (await context.loadSessionState()).activeFrameIndex;
  if (options.frame !== undefined) {
    const parsed = parseInt(options.frame, 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      writeError("Invalid frame index. Use an integer >= 0.", context.outputMode);
      return undefined;
    }
    frameIndex = parsed;
  }
  return { extClient, tid, frameIndex };
}

function registerInfo(parent: Command, groupName: string, asAlias: boolean): void {
  const info = parent
    .command("info")
    .description("Show extended target information (type, symbol, target, batch)");

  info
    .command("type")
    .description("Show type information")
    .argument("<name>", "Type name")
    .action(async (name: string) => {
      try {
        const resolved = await resolveInfoContext({});
        if (!resolved) return;
        if (typeof resolved.extClient.getTypeInfo !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Type information is not supported by this protocol.");
        }
        const result = await resolved.extClient.getTypeInfo(name);
        writeResult("Type", JSON.stringify(result), context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Info failed");
      }
    });

  info
    .command("symbol")
    .description("Show symbol information")
    .argument("[name]", "Symbol name")
    .option("--thread <id>", "Thread ID (defaults to active thread)")
    .option("--frame <index>", "Stack frame index")
    .action(async (name?: string, options?: { thread?: string; frame?: string }) => {
      try {
        const resolved = await resolveInfoContext(options ?? {});
        if (!resolved) return;
        if (typeof resolved.extClient.getSymbol !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Symbol information is not supported by this protocol.");
        }
        const result = await resolved.extClient.getSymbol(resolved.tid, resolved.frameIndex, name);
        writeResult("Symbol", JSON.stringify(result), context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Info failed");
      }
    });

  info
    .command("target")
    .description("Show target metadata")
    .action(async () => {
      try {
        const resolved = await resolveInfoContext({});
        if (!resolved) return;
        if (typeof resolved.extClient.getTargetMetadata !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Target metadata is not supported by this protocol.");
        }
        const result = await resolved.extClient.getTargetMetadata();
        writeResult("Target", JSON.stringify(result), context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Info failed");
      }
    });

  info
    .command("batch")
    .description("Show thread batch information")
    .option("--thread <id>", "Thread ID (defaults to active thread)")
    .action(async (options?: { thread?: string }) => {
      try {
        const resolved = await resolveInfoContext(options ?? {});
        if (!resolved) return;
        if (typeof resolved.extClient.getThreadBatchInfo !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Thread batch information is not supported by this protocol.");
        }
        const result = await resolved.extClient.getThreadBatchInfo(resolved.tid);
        writeResult("Batch", JSON.stringify(result), context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Info failed");
      }
    });

  if (asAlias) markDeprecatedAlias(info, groupName);
}
