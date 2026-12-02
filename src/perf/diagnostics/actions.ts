/**
 * Finding to next-action mapping
 *
 * Turns a finding code into a copy-pasteable `dap perf run` command so
 * humans and agents never have to invent flags.
 */

import type { Finding, PerfTarget } from "../types/index.js";

/** A recommended next step */
export interface NextAction {
  reason: string;
  command: string;
  destructive: boolean;
}

function run(capability: string, pid: number, extra = ""): string {
  return `dap perf run ${capability} --pid ${pid}${extra === "" ? "" : ` ${extra}`}`;
}

/** Map findings to concrete next actions */
export function nextActionsFor(findings: Finding[], target: PerfTarget): NextAction[] {
  const actions: NextAction[] = [];
  const seen = new Set<string>();
  const push = (action: NextAction): void => {
    if (!seen.has(action.command)) {
      seen.add(action.command);
      actions.push(action);
    }
  };

  for (const finding of findings) {
    switch (finding.code) {
      case "HEAP_USED_HIGH":
      case "HEAP_NEAR_FULL":
        push({
          reason: "Inspect heap growth between two samples",
          command: run("mem.diff", target.pid, "--interval 10000"),
          destructive: false,
        });
        break;
      case "GC_PAUSE_PERCENT_HIGH":
      case "GC_PAUSE_LONG":
        push({
          reason: "Collect a GC sample over a longer window",
          command: run("gc.sample", target.pid, "--interval 1000 --duration 15s"),
          destructive: false,
        });
        if (target.runtime === "jvm") {
          push({
            reason: "Record JFR for pause attribution",
            command: run("gc.jfr", target.pid, "--duration 15s"),
            destructive: false,
          });
        }
        break;
      case "THREAD_DEADLOCK":
        push({
          reason: "Dump thread stacks to confirm the deadlock",
          command: run("thread.dump", target.pid),
          destructive: false,
        });
        break;
      case "THREAD_BLOCKED_HOT":
        push({
          reason: "Sample stacks to find blocked call sites",
          command: run("thread.hang", target.pid, "--samples 3"),
          destructive: false,
        });
        break;
      case "LOCK_CONTENTION":
        push({
          reason: "Profile lock contention",
          command: run("thread.lock", target.pid, "--tool auto"),
          destructive: false,
        });
        break;
      case "OFFCPU_HIGH":
        push({
          reason: "Sample off-CPU time",
          command: run("cpu.offcpu", target.pid, "--duration 5s"),
          destructive: false,
        });
        break;
      case "CPU_SYMBOL_POOR":
        push({
          reason: "Check symbol quality before deeper CPU analysis",
          command: run("native.symbols", target.pid),
          destructive: false,
        });
        break;
      default:
        break;
    }
  }

  if (actions.length === 0) {
    push({
      reason: "Run a baseline CPU profile",
      command: run("cpu.profile", target.pid, "--duration 8s"),
      destructive: false,
    });
  }
  return actions;
}
