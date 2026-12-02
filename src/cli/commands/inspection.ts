import type { Command } from "commander";
import { context } from "../context.js";
import { writeContext, writeError, writeMessage, writeResult, writeSuccess, writeTable } from "../formatter.js";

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
      writeError(`Frame switch failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });

// ─── context - Show context ─────────────────────────────────────────────────

program
  .command("context")
  .alias("c")
  .description("Show current debug context")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .option("-l, --lines <number>", "Number of source context lines")
  .action(async (threadId?: string, options?: { lines?: string }) => {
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

      writeContext(ctx, context.outputMode);
    } catch (err) {
      writeError(`Context failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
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
      const frameIndex = options?.frame !== undefined
        ? parseInt(options.frame, 10) || 0
        : (await context.loadSessionState()).activeFrameIndex;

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
      writeError(`Eval failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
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
      const frameIndex = options?.frame !== undefined
        ? parseInt(options.frame, 10) || 0
        : (await context.loadSessionState()).activeFrameIndex;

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
      writeError(`Inspect failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });

// ─── threads - List threads ─────────────────────────────────────────────────

program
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
      );
    } catch (err) {
      writeError(`List threads failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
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
      writeError(`Switch thread failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });
}
