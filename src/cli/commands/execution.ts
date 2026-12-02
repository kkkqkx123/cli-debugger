import type { Command } from "commander";
import { STOP_EVENT_TYPES } from "../../daemon/index.js";
import { context } from "../context.js";
import { writeError, writeMessage, writeSuccess } from "../formatter.js";

export function registerExecutionCommands(program: Command): void {
// ─── step - Step execution ──────────────────────────────────────────────────

program
  .command("step")
  .description("Step through code execution")
  .argument("[direction]", "Step direction: in, out, over (default: over)", "over")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .action(async (direction: string, threadId?: string) => {
    try {
      const client = context.requireClient();
      const tid = await context.resolveThreadId(threadId);

      switch (direction) {
        case "in":
          await client.stepInto(tid);
          break;
        case "out":
          await client.stepOut(tid);
          break;
        case "over":
        default:
          await client.stepOver(tid);
          break;
      }

      await context.emitAutoContext(tid);
    } catch (err) {
      writeError(`Step failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });

// ─── continue - Continue execution ──────────────────────────────────────────

program
  .command("continue")
  .description("Continue execution")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .option("--to <location>", "Run to specified location (file:line)")
  .action(async (threadId: string | undefined, options: { to?: string }) => {
    try {
      const client = context.requireClient();
      const tid = await context.resolveThreadId(threadId);

      if (options.to) {
        // Set temporary breakpoint and continue
        const match = options.to.match(/^(.+):(\d+)$/);
        if (match) {
          const [, file, lineStr] = match;
          const sid = context.sessionManager.getCurrentSessionId();
          let baselineSeq: number | undefined;
          if (context.daemonMode && context.daemonClient) {
            try {
              baselineSeq = await context.daemonClient.latestSeq(sid);
            } catch {
              // Fall back to server-side watermarks
            }
          }
          const bpId = await client.setBreakpoint(`${file}:${lineStr}`);
          await client.resume(tid);
          writeMessage(`Running to ${options.to}...`, context.outputMode);

          let hitThreadId: string | undefined;
          try {
            if (context.daemonMode && context.daemonClient) {
              const hit = (await context.daemonClient.awaitStop(
                30000,
                sid,
                baselineSeq,
                baselineSeq === undefined ? "new" : "since",
              )) as {
                event: { threadId?: string };
              } | null;
              hitThreadId = hit?.event?.threadId;
            } else {
              const deadline = Date.now() + 30000;
              while (Date.now() < deadline) {
                const remaining = Math.max(deadline - Date.now(), 50);
                const event = await client.waitForEvent(remaining);
                if (event && STOP_EVENT_TYPES.includes(event.type)) {
                  hitThreadId = event.threadId;
                  break;
                }
              }
            }
          } finally {
            try {
              await client.removeBreakpoint(bpId);
            } catch {
              // Ignore
            }
          }

          if (hitThreadId) {
            await context.saveSessionState({ activeThreadId: hitThreadId });
          }
          await context.emitAutoContext(hitThreadId ?? tid);
        } else {
          writeError("Invalid --to format. Use file:line (e.g., src/main.ts:42)", context.outputMode);
          return;
        }
      } else {
        await client.resume(tid);
        await context.emitAutoContext(tid);
      }
    } catch (err) {
      writeError(`Continue failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });

// ─── pause - Pause execution ────────────────────────────────────────────────

program
  .command("pause")
  .description("Pause a running program")
  .argument("[thread-id]", "Thread ID (defaults to active thread)")
  .action(async (threadId?: string) => {
    try {
      const client = context.requireClient();
      const tid = await context.resolveThreadId(threadId);
      await client.suspend(tid);
      writeSuccess("Program paused", context.outputMode);
      await context.emitAutoContext(tid);
    } catch (err) {
      writeError(`Pause failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });
}
