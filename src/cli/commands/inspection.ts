import type { Command } from "commander";
import { context } from "../context.js";
import { writeContext, writeError, writeMessage, writeResult, writeSuccess, writeSummary, writeTable, writeCliError } from "../formatter.js";
import type { ContextField } from "../formatter.js";
import { commandError, ErrorCodes } from "../../protocol/errors.js";

export function registerInspectionCommands(program: Command): void {
// ─── frame - Select the active stack frame ───────────────────────────────────

program
  .command("frame")
  .description("Select the active stack frame (index, up, or down)")
  .argument("<target>", "Frame index, or 'up'/'down' to move relative")
  .action(async (target: string) => {
    try {
      const client = context.requireClient();
      const state = await context.loadSessionState();
      const current = state.activeFrameIndex;
      if (!state.activeThreadId) {
        writeError("No active thread. Select a thread first.", context.outputMode);
        return;
      }
      const frames = await client.stack(state.activeThreadId);
      let index: number;
      if (target === "up") {
        index = current + 1;
      } else if (target === "down") {
        index = Math.max(0, current - 1);
      } else {
        index = parseInt(target, 10);
        if (isNaN(index) || index < 0) {
          writeError("Invalid frame target. Use an index >= 0, 'up' or 'down'.", context.outputMode);
          return;
        }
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

// ─── context - Show context ─────────────────────────────────────────────────

program
  .command("context")
  .alias("c")
  .description("Show current debug context")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .option("-l, --lines <number>", "Number of source context lines")
  .option("--fields <list>", "Comma-separated sections (overrides --fields)")
  .option("--stack-limit <number>", "Maximum stack frames (overrides --stack-limit)")
  .option("--locals-limit <number>", "Maximum variables (overrides --locals-limit)")
  .option("--threads-limit <number>", "Maximum threads (overrides --threads-limit)")
  .option("--source-limit <number>", "Maximum source lines (overrides --source-limit)")
  .option("--output-limit <number>", "Maximum output lines (overrides --output-limit)")
  .option("--max-value-length <number>", "Maximum value length (overrides --max-value-length)")
  .option("--max-array-preview <number>", "Maximum array items (overrides --max-array-preview)")
  .option("--filter <pattern>", "Substring filter (overrides --filter)")
  .option("--no-redact", "Disable secret redaction for this view")
  .option("--quiet", "Print a one-line summary")
  .action(async (threadId?: string, options?: { lines?: string; fields?: string; stackLimit?: string; localsLimit?: string; threadsLimit?: string; sourceLimit?: string; outputLimit?: string; maxValueLength?: string; maxArrayPreview?: string; filter?: string; redact?: boolean; quiet?: boolean }) => {
    try {
      const client = context.requireClient();
      const state = await context.loadSessionState();
      const tid = threadId ?? state.activeThreadId;

      if (!tid) {
        writeError("No thread available. Start a debug session first.", context.outputMode);
        return;
      }

      const opts = { ...options };
      if (opts.lines) {
        context.contextLines = parseInt(opts.lines, 10) || 5;
      }

      const ctx = await context.buildAutoContext(tid, {
        includeSource: true,
        includeLocals: true,
        includeStack: true,
      });

      // Add breakpoints
      try {
        ctx.breakpoints = await client.breakpoints();
      } catch {
        // Ignore
      }

      if (opts.quiet === true || context.quiet) {
        writeSummary(ctx, context.outputMode);
        return;
      }

      const knownFields: ContextField[] = ["thread", "location", "source", "locals", "stack", "output", "threads", "breakpoints"];
      const parsedFields = opts.fields !== undefined && opts.fields !== ""
        ? (opts.fields.split(",").map((part) => part.trim().toLowerCase()).filter((part): part is ContextField => (knownFields as string[]).includes(part)))
        : undefined;
      const view = {
        ...context.viewOptions(),
        ...(parsedFields !== undefined && parsedFields.length > 0 ? { fields: parsedFields } : {}),
        ...(opts.stackLimit !== undefined ? { stackLimit: parseInt(opts.stackLimit, 10) } : {}),
        ...(opts.localsLimit !== undefined ? { localsLimit: parseInt(opts.localsLimit, 10) } : {}),
        ...(opts.threadsLimit !== undefined ? { threadsLimit: parseInt(opts.threadsLimit, 10) } : {}),
        ...(opts.sourceLimit !== undefined ? { sourceLimit: parseInt(opts.sourceLimit, 10) } : {}),
        ...(opts.outputLimit !== undefined ? { outputLimit: parseInt(opts.outputLimit, 10) } : {}),
        ...(opts.maxValueLength !== undefined ? { maxValueLength: parseInt(opts.maxValueLength, 10) } : {}),
        ...(opts.maxArrayPreview !== undefined ? { maxArrayPreview: parseInt(opts.maxArrayPreview, 10) } : {}),
        ...(opts.filter !== undefined ? { pattern: opts.filter } : {}),
        ...(opts.redact === false ? { redact: false } : {}),
      };
      writeContext(ctx, context.outputMode, view);
    } catch (err) {
      writeCliError(err, context.outputMode, "Context failed");
    }
  });

// ─── eval - Evaluate expression ─────────────────────────────────────────────

program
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

      // Try extended eval first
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
        // Fallback: show locals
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

// ─── inspect - Inspect variable ─────────────────────────────────────────────

program
  .command("inspect")
  .description("Inspect a variable or object")
  .argument("<variable>", "Variable name to inspect")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .option("--depth <number>", "Inspection depth", "1")
  .option("--frame <index>", "Stack frame index")
  .action(async (variable: string, threadId?: string, options?: { depth?: string; frame?: string }) => {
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

      // Show locals and find the requested variable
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
  });

// ─── threads - List threads ─────────────────────────────────────────────────

program
  .command("threads")
  .description("List all threads")
  .option("--limit <number>", "Maximum rows (overrides --limit)")
  .option("--filter <pattern>", "Substring filter on id, name or state")
  .action(async (options?: { limit?: string; filter?: string }) => {
    try {
      const client = context.requireClient();
      const threads = await client.threads();
      if (threads.length === 0) {
        writeMessage("No threads", context.outputMode);
        return;
      }
      const limit = options?.limit !== undefined
        ? parseInt(options.limit, 10)
        : context.tableLimit;
      const pattern = options?.filter ?? context.tablePattern;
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

// ─── thread - Switch active thread ──────────────────────────────────────────

program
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

// ─── info - Extended target inspection ─────────────────────────────────────

program
  .command("info")
  .description("Show extended target information (type, symbol, target, batch)")
  .argument("<kind>", "Information kind: type, symbol, target or batch")
  .argument("[name]", "Type or symbol name (required for type, optional for symbol)")
  .option("--thread <id>", "Thread ID (defaults to active thread)")
  .option("--frame <index>", "Stack frame index")
  .action(async (kind: string, name?: string, options?: { thread?: string; frame?: string }) => {
    try {
      const normalized = kind.toLowerCase();
      if (normalized !== "type" && normalized !== "symbol" && normalized !== "target" && normalized !== "batch") {
        writeError("Invalid info kind. Use type, symbol, target or batch.", context.outputMode);
        return;
      }
      if (normalized === "type" && (name === undefined || name.trim() === "")) {
        writeError("Info type requires a type name.", context.outputMode);
        return;
      }
      const extClient = context.sessionManager.getExtendedClient();
      if (!extClient) {
        throw commandError(ErrorCodes.ResourceNotFound, "No active debug session.");
      }
      const tid = await context.resolveThreadId(options?.thread);
      let frameIndex = (await context.loadSessionState()).activeFrameIndex;
      if (options?.frame !== undefined) {
        const parsed = parseInt(options.frame, 10);
        if (!Number.isInteger(parsed) || parsed < 0) {
          writeError("Invalid frame index. Use an integer >= 0.", context.outputMode);
          return;
        }
        frameIndex = parsed;
      }
      if (normalized === "type") {
        if (typeof extClient.getTypeInfo !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Type information is not supported by this protocol.");
        }
        const info = await extClient.getTypeInfo(name as string);
        writeResult("Type", JSON.stringify(info), context.outputMode);
        return;
      }
      if (normalized === "symbol") {
        if (typeof extClient.getSymbol !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Symbol information is not supported by this protocol.");
        }
        const info = await extClient.getSymbol(tid, frameIndex, name);
        writeResult("Symbol", JSON.stringify(info), context.outputMode);
        return;
      }
      if (normalized === "target") {
        if (typeof extClient.getTargetMetadata !== "function") {
          throw commandError(ErrorCodes.UnsupportedCommand, "Target metadata is not supported by this protocol.");
        }
        const info = await extClient.getTargetMetadata();
        writeResult("Target", JSON.stringify(info), context.outputMode);
        return;
      }
      if (typeof extClient.getThreadBatchInfo !== "function") {
        throw commandError(ErrorCodes.UnsupportedCommand, "Thread batch information is not supported by this protocol.");
      }
      const info = await extClient.getThreadBatchInfo(tid);
      writeResult("Batch", JSON.stringify(info), context.outputMode);
    } catch (err) {
      writeCliError(err, context.outputMode, "Info failed");
    }
  });
}
