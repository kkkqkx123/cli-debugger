import type { Command } from "commander";
import { context } from "../context.js";
import { writeError, writeMessage, writeSuccess, writeTable } from "../formatter.js";

export function registerBreakpointCommands(program: Command): void {
// ─── break - Breakpoint management ─────────────────────────────────────────

const breakCmd = program
  .command("break")
  .alias("b")
  .description("Manage breakpoints");

breakCmd
  .command("list")
  .alias("ls")
  .description("List all breakpoints")
  .action(async () => {
    try {
      const client = context.requireClient();
      const bps = await client.breakpoints();
      if (bps.length === 0) {
        writeMessage("No breakpoints set", context.outputMode);
        return;
      }
      writeTable(
        ["ID", "Location", "Enabled", "Hits", "Condition"],
        bps.map((bp) => [
          bp.id,
          bp.location,
          bp.enabled ? "Yes" : "No",
          String(bp.hitCount),
          bp.condition ?? "-",
        ]),
        context.outputMode,
      );
    } catch (err) {
      writeError(`List breakpoints failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });

breakCmd
  .command("add")
  .description("Add a breakpoint")
  .argument("<location>", "Breakpoint location (file:line or file:line:condition; use 'exception' for exception breakpoints)")
  .option("--type <type>", "Breakpoint type: line, exception, method-entry, method-exit (default: line)", "line")
  .option("--condition <expr>", "Breakpoint condition (overrides the inline file:line:condition form)")
  .option("--hit-count <n>", "Stop on the Nth hit (supported by jdwp, dlv, lldb and DAP)")
  .action(async (location: string, options: { type?: string; condition?: string; hitCount?: string }) => {
    try {
      const client = context.requireClient();
      const bpType = (options.type ?? "line") as "line" | "exception" | "method-entry" | "method-exit";

      // Parse optional condition from location (file:line:condition)
      const parts = location.split(":");
      let fileLine: string;
      let condition: string | undefined;

      if (parts.length >= 3) {
        // file:line:condition
        fileLine = `${parts[0]}:${parts[1]}`;
        condition = parts.slice(2).join(":");
      } else {
        fileLine = location;
      }

      if (options.condition) {
        condition = options.condition;
      }

      let hitCount: number | undefined;
      if (options.hitCount !== undefined) {
        hitCount = parseInt(options.hitCount, 10);
        if (!Number.isFinite(hitCount) || hitCount <= 0) {
          writeError("--hit-count must be a positive integer", context.outputMode);
          return;
        }
      }

      const bpId = await client.setBreakpoint(fileLine, condition, bpType, hitCount);
      writeSuccess(
        `Breakpoint ${bpId} set at ${fileLine} (type: ${bpType}${
          hitCount ? `, hit count ${hitCount}` : ""
        })`,
        context.outputMode,
      );
      await context.emitAutoContext();
    } catch (err) {
      writeError(`Add breakpoint failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });

breakCmd
  .command("remove")
  .alias("rm")
  .description("Remove a breakpoint")
  .argument("<id>", "Breakpoint ID to remove")
  .action(async (id: string) => {
    try {
      const client = context.requireClient();
      await client.removeBreakpoint(id);
      writeSuccess(`Breakpoint ${id} removed`, context.outputMode);
      await context.emitAutoContext();
    } catch (err) {
      writeError(`Remove breakpoint failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });

breakCmd
  .command("clear")
  .description("Clear all breakpoints")
  .action(async () => {
    try {
      const client = context.requireClient();
      await client.clearBreakpoints();
      writeSuccess("All breakpoints cleared", context.outputMode);
      await context.emitAutoContext();
    } catch (err) {
      writeError(`Clear breakpoints failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });

breakCmd
  .command("enable")
  .alias("on")
  .description("Enable a breakpoint")
  .argument("<id>", "Breakpoint ID to enable")
  .action(async (id: string) => {
    try {
      context.requireClient();
      await context.sessionManager.enableBreakpoint(id, context.sessionManager.getCurrentSessionId());
      writeSuccess(`Breakpoint ${id} enabled`, context.outputMode);
      await context.emitAutoContext();
    } catch (err) {
      writeError(`Enable breakpoint failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });

breakCmd
  .command("disable")
  .alias("off")
  .description("Disable a breakpoint")
  .argument("<id>", "Breakpoint ID to disable")
  .action(async (id: string) => {
    try {
      context.requireClient();
      await context.sessionManager.disableBreakpoint(id, context.sessionManager.getCurrentSessionId());
      writeSuccess(`Breakpoint ${id} disabled`, context.outputMode);
      await context.emitAutoContext();
    } catch (err) {
      writeError(`Disable breakpoint failed: ${err instanceof Error ? err.message : String(err)}`, context.outputMode);
    }
  });
}
