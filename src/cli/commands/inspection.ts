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
  registerWatch(group);
  registerMemory(group);
  registerDisassemble(group);
  registerRegisters(group);
  registerModules(group);
  registerVarPath(group);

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

/** Resolve the extended client or throw a command error when no session is active */
function requireExtendedClient(): NonNullable<ReturnType<typeof context.sessionManager.getExtendedClient>> {
  const client = context.sessionManager.getExtendedClient();
  if (!client) {
    throw commandError(ErrorCodes.ResourceNotFound, "No active debug session.");
  }
  return client;
}

/** Parse an address given as 0x-prefixed hex or decimal */
function parseAddress(raw: string): number {
  const trimmed = raw.trim();
  const value = trimmed.toLowerCase().startsWith("0x")
    ? Number.parseInt(trimmed.slice(2), 16)
    : Number.parseInt(trimmed, 10);
  if (!Number.isFinite(value) || value < 0) {
    throw commandError(ErrorCodes.InvalidInput, `Invalid address: '${raw}'`);
  }
  return value;
}

function registerWatch(parent: Command): void {
  const watch = parent.command("watch").description("Hardware watchpoints (data breakpoints)");

  watch
    .command("add")
    .description("Add a watchpoint on a variable expression or an absolute address")
    .argument("<target>", "Variable expression (e.g. g_counter) or address (0x1000)")
    .option("--size <bytes>", "Number of bytes to watch (1-8)", "4")
    .option("--read", "Stop on reads")
    .option("--write", "Stop on writes (default)")
    .option("--thread <id>", "Thread ID for expression resolution")
    .option("--frame <index>", "Frame index for expression resolution")
    .action(async (
      target: string,
      options: { size?: string; read?: boolean; write?: boolean; thread?: string; frame?: string },
    ) => {
      try {
        const ext = requireExtendedClient();
        if (typeof ext.setWatchpoint !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Watchpoints are not supported by this protocol.");
        }
        const isAddress = /^0x[0-9a-fA-F]+$/.test(target.trim()) || /^\d+$/.test(target.trim());
        const size = Number.parseInt(options.size ?? "4", 10);
        if (!Number.isInteger(size) || size < 1 || size > 8) {
          writeError("--size must be an integer between 1 and 8.", context.outputMode);
          return;
        }
        const info = await ext.setWatchpoint({
          ...(isAddress ? { address: parseAddress(target) } : { expression: target }),
          size,
          read: options.read === true,
          write: options.write !== false,
          ...(options.thread === undefined ? {} : { threadId: options.thread }),
          ...(options.frame === undefined ? {} : { frameIndex: Number.parseInt(options.frame, 10) }),
        });
        writeResult("Watchpoint", `${info.id} @ 0x${info.address.toString(16)} (size ${info.size})`, context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Add watchpoint failed");
      }
    });

  watch
    .command("list")
    .description("List active watchpoints")
    .action(async () => {
      try {
        const ext = requireExtendedClient();
        if (typeof ext.watchpoints !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Watchpoints are not supported by this protocol.");
        }
        const points = await ext.watchpoints();
        if (points.length === 0) {
          writeMessage("No watchpoints", context.outputMode);
          return;
        }
        writeTable(
          ["ID", "Address", "Size", "Read", "Write", "HitCount", "Enabled"],
          points.map((point) => [
            point.id,
            `0x${point.address.toString(16)}`,
            String(point.size),
            point.read ? "Yes" : "No",
            point.write ? "Yes" : "No",
            String(point.hitCount),
            point.enabled ? "Yes" : "No",
          ]),
          context.outputMode,
        );
      } catch (err) {
        writeCliError(err, context.outputMode, "List watchpoints failed");
      }
    });

  watch
    .command("remove")
    .description("Remove a watchpoint by id")
    .argument("<id>", "Watchpoint ID")
    .action(async (id: string) => {
      try {
        const ext = requireExtendedClient();
        if (typeof ext.removeWatchpoint !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Watchpoints are not supported by this protocol.");
        }
        await ext.removeWatchpoint(id);
        writeSuccess(`Removed watchpoint ${id}`, context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Remove watchpoint failed");
      }
    });
}

function registerMemory(parent: Command): void {
  const memory = parent.command("memory").description("Read or write process memory");

  memory
    .command("read")
    .description("Read memory at an address")
    .argument("<address>", "Address (0x...)")
    .requiredOption("--size <bytes>", "Number of bytes to read")
    .option("--thread <id>", "Thread ID for expression resolution")
    .option("--frame <index>", "Frame index for expression resolution")
    .action(async (address: string, options: { size: string; thread?: string; frame?: string }) => {
      try {
        const ext = requireExtendedClient();
        if (typeof ext.readMemory !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Memory read is not supported by this protocol.");
        }
        const size = Number.parseInt(options.size, 10);
        if (!Number.isInteger(size) || size <= 0) {
          writeError("--size must be a positive integer.", context.outputMode);
          return;
        }
        const result = await ext.readMemory({
          address: parseAddress(address),
          size,
          ...(options.thread === undefined ? {} : { threadId: options.thread }),
          ...(options.frame === undefined ? {} : { frameIndex: Number.parseInt(options.frame, 10) }),
        });
        writeResult("Address", `0x${result.address.toString(16)}`, context.outputMode);
        writeResult("Bytes", String(result.bytesRead), context.outputMode);
        writeResult("Hex", result.hex, context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Memory read failed");
      }
    });

  memory
    .command("write")
    .description("Write memory at an address")
    .argument("<address>", "Address (0x...)")
    .argument("<data>", "Data payload")
    .option("--data-format <format>", "base64, hex or utf8", "utf8")
    .action(async (address: string, data: string, options: { dataFormat?: string }) => {
      try {
        const ext = requireExtendedClient();
        if (typeof ext.writeMemory !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Memory write is not supported by this protocol.");
        }
        const format = (options.dataFormat ?? "utf8") as "base64" | "hex" | "utf8";
        if (!["base64", "hex", "utf8"].includes(format)) {
          writeError("--data-format must be base64, hex or utf8.", context.outputMode);
          return;
        }
        const result = await ext.writeMemory({ address: parseAddress(address), data, format });
        writeResult("Written", String(result.bytesWritten), context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Memory write failed");
      }
    });
}

function registerDisassemble(parent: Command): void {
  parent
    .command("disassemble")
    .description("Disassemble instructions around a frame or address")
    .option("--thread <id>", "Thread ID (defaults to active thread)")
    .option("--frame <index>", "Stack frame index")
    .option("--start <address>", "Start address (0x...)")
    .option("--count <n>", "Number of instructions", "10")
    .action(async (options: { thread?: string; frame?: string; start?: string; count?: string }) => {
      try {
        const ext = requireExtendedClient();
        if (typeof ext.disassemble !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Disassembly is not supported by this protocol.");
        }
        const count = Number.parseInt(options.count ?? "10", 10);
        if (!Number.isInteger(count) || count <= 0) {
          writeError("--count must be a positive integer.", context.outputMode);
          return;
        }
        const state = await context.loadSessionState();
        const threadId = options.thread ?? state.activeThreadId;
        const frameIndex = options.frame === undefined ? state.activeFrameIndex : Number.parseInt(options.frame, 10);
        const instructions = await ext.disassemble({
          ...(threadId === undefined ? {} : { threadId }),
          frameIndex,
          ...(options.start === undefined ? {} : { startAddress: parseAddress(options.start) }),
          count,
        });
        writeTable(
          ["Address", "Instruction", "Symbol", "Source"],
          instructions.map((instruction) => [
            `0x${instruction.address.toString(16)}`,
            `${instruction.mnemonic} ${instruction.operands}`.trim(),
            instruction.symbol ?? "",
            instruction.file ? `${instruction.file}:${instruction.line ?? 0}` : "",
          ]),
          context.outputMode,
        );
      } catch (err) {
        writeCliError(err, context.outputMode, "Disassemble failed");
      }
    });
}

function registerRegisters(parent: Command): void {
  parent
    .command("registers")
    .description("Show register sets for a frame")
    .option("--thread <id>", "Thread ID (defaults to active thread)")
    .option("--frame <index>", "Stack frame index")
    .action(async (options: { thread?: string; frame?: string }) => {
      try {
        const resolved = await resolveInfoContext(options);
        if (!resolved) return;
        if (typeof resolved.extClient.registers !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Register inspection is not supported by this protocol.");
        }
        const sets = await resolved.extClient.registers(resolved.tid, resolved.frameIndex);
        const rows: string[][] = [];
        for (const set of sets) {
          for (const reg of set.registers) {
            rows.push([set.name, reg.name, reg.value, reg.type ?? "", String(reg.size ?? "")]);
          }
        }
        if (rows.length === 0) {
          writeMessage("No registers", context.outputMode);
          return;
        }
        writeTable(["Set", "Register", "Value", "Type", "Size"], rows, context.outputMode);
      } catch (err) {
        writeCliError(err, context.outputMode, "Registers failed");
      }
    });
}

function registerModules(parent: Command): void {
  parent
    .command("modules")
    .description("List loaded modules")
    .action(async () => {
      try {
        const ext = requireExtendedClient();
        if (typeof ext.getModules !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Module inspection is not supported by this protocol.");
        }
        const modules = await ext.getModules();
        if (modules.length === 0) {
          writeMessage("No modules", context.outputMode);
          return;
        }
        writeTable(
          ["Name", "File", "UUID", "Sections", "Symbols"],
          modules.map((entry) => [
            entry.name,
            entry.file,
            entry.uuid,
            String(entry.numSections),
            String(entry.numSymbols),
          ]),
          context.outputMode,
        );
      } catch (err) {
        writeCliError(err, context.outputMode, "Modules failed");
      }
    });
}

function registerVarPath(parent: Command): void {
  parent
    .command("var-path")
    .description("Resolve a variable by member/index path in a frame")
    .argument("<path>", "Variable path, e.g. obj->field or arr[0]")
    .option("--thread <id>", "Thread ID (defaults to active thread)")
    .option("--frame <index>", "Stack frame index")
    .action(async (varPath: string, options: { thread?: string; frame?: string }) => {
      try {
        const resolved = await resolveInfoContext(options);
        if (!resolved) return;
        if (typeof resolved.extClient.getVariableByPath !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Variable path resolution is not supported by this protocol.");
        }
        const variable = await resolved.extClient.getVariableByPath(
          resolved.tid,
          resolved.frameIndex,
          varPath,
        );
        writeTable(
          ["Property", "Value"],
          [
            ["Name", variable.name],
            ["Type", variable.type],
            ["Value", variable.isNull ? "null" : String(variable.value)],
            ["Primitive", variable.isPrimitive ? "Yes" : "No"],
            ["Null", variable.isNull ? "Yes" : "No"],
          ],
          context.outputMode,
        );
      } catch (err) {
        writeCliError(err, context.outputMode, "Var-path failed");
      }
    });
}
