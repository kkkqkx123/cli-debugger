import type { Command } from "commander";
import { STOP_EVENT_TYPES } from "../../daemon/index.js";
import { context } from "../context.js";
import { parseLocation } from "../location.js";
import { markDeprecatedAlias } from "../command-meta.js";
import { writeError, writeMessage, writeSuccess, writeCliError } from "../formatter.js";
import { commandError, ErrorCodes } from "../../protocol/errors.js";

const STEP_DIRECTIONS = ["in", "out", "over"] as const;

export function registerExecutionCommands(program: Command): void {
  const group = program.command("exec").description("Execution control (step, continue, pause)");
  registerExecutionGroup(group, "exec", false);
  // Preserve the former top-level commands as hidden compatibility aliases.
  registerExecutionGroup(program, "exec", true);
}

function registerExecutionGroup(parent: Command, groupName: string, asAlias: boolean): void {
  registerStep(parent, groupName, asAlias);
  registerContinue(parent, groupName, asAlias);
  registerPause(parent, groupName, asAlias);
}

function registerStep(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("step")
    .description("Step through code execution")
    .argument("[direction]", "Step direction: in, out, over (default: over)")
    .argument("[thread-id]", "Thread ID (defaults to active thread)")
    .option("--in", "Step into")
    .option("--out", "Step out")
    .option("--over", "Step over")
    .option("--instruction", "Step a single machine instruction")
    .option("--count <n>", "Number of instructions to step (with --instruction)", "1")
    .action(async (
      direction: string | undefined,
      threadId: string | undefined,
      options: { in?: boolean; out?: boolean; over?: boolean; instruction?: boolean; count?: string },
    ) => {
      try {
        const flagCount = [options.in, options.out, options.over].filter((flag) => flag === true).length;
        if (flagCount > 1) {
          writeError("Use only one of --in, --out or --over.", context.outputMode);
          return;
        }
        const flagDirection = options.in === true
          ? "in"
          : options.out === true
            ? "out"
            : options.over === true
              ? "over"
              : undefined;
        const rawDirection = flagDirection ?? direction ?? "over";
        const normalized = rawDirection.trim().toLowerCase();
        if (!(STEP_DIRECTIONS as readonly string[]).includes(normalized)) {
          writeError(
            `Invalid step direction '${rawDirection}'. Use one of: ${STEP_DIRECTIONS.join(", ")}.`,
            context.outputMode,
          );
          return;
        }

        const client = context.requireClient();
        const tid = await context.resolveThreadId(threadId);

        if (options.instruction === true) {
          const extClient = context.sessionManager.getExtendedClient();
          if (!extClient || typeof extClient.stepInstruction !== "function") {
            throw commandError(ErrorCodes.UnsupportedCommand, "Instruction stepping is not supported by this protocol.");
          }
          const count = Number.parseInt(options.count ?? "1", 10);
          if (!Number.isInteger(count) || count <= 0) {
            writeError("--count must be a positive integer.", context.outputMode);
            return;
          }
          await extClient.stepInstruction(tid, { count, over: normalized === "over" });
          await context.emitAutoContext(tid);
          return;
        }

        switch (normalized) {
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
        writeCliError(err, context.outputMode, "Step failed");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}

function registerContinue(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
    .command("continue")
    .description("Continue execution")
    .argument("[thread-id]", "Thread ID (defaults to active thread)")
    .option("--to <location>", "Run to specified location (file:line[:condition])")
    .option("--timeout <ms>", "Run-to wait timeout in milliseconds", "30000")
    .action(async (threadId: string | undefined, options: { to?: string; timeout?: string }) => {
      try {
        const client = context.requireClient();
        const tid = await context.resolveThreadId(threadId);

        if (options.to) {
          const timeoutMs = Number.parseInt(options.timeout ?? "30000", 10);
          if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            writeError("--timeout must be a positive integer", context.outputMode);
            return;
          }

          const target = parseLocation(options.to);
          if (target.line === undefined || target.fileLine.startsWith(":")) {
            writeError(
              "Invalid --to format. Use file:line[:condition] (e.g., src/main.ts:42)",
              context.outputMode,
            );
            return;
          }

          const sid = context.sessionManager.getCurrentSessionId();
          let baselineSeq: number | undefined;
          if (context.daemonMode && context.daemonClient) {
            try {
              baselineSeq = await context.daemonClient.latestSeq(sid);
            } catch {
              // Fall back to server-side watermarks
            }
          }
          const bpId = target.condition === undefined
            ? await client.setBreakpoint(target.fileLine)
            : await client.setBreakpoint(target.fileLine, target.condition);
          await client.resume(tid);
          writeMessage(`Running to ${options.to}...`, context.outputMode);

          let hitThreadId: string | undefined;
          try {
            if (context.daemonMode && context.daemonClient) {
              const hit = (await context.daemonClient.awaitStop({
                timeoutMs,
                sessionId: sid,
                afterSeq: baselineSeq,
                mode: baselineSeq === undefined ? "new" : "since",
              })) as {
                event: { threadId?: string };
              } | null;
              hitThreadId = hit?.event?.threadId;
            } else {
              const deadline = Date.now() + timeoutMs;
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
          await client.resume(tid);
          await context.emitAutoContext(tid);
        }
      } catch (err) {
        writeCliError(err, context.outputMode, "Continue failed");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}

function registerPause(parent: Command, groupName: string, asAlias: boolean): void {
  const cmd = parent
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
        writeCliError(err, context.outputMode, "Pause failed");
      }
    });
  if (asAlias) markDeprecatedAlias(cmd, groupName);
}
