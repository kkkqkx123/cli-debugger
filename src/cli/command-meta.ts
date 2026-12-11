/**
 * Command metadata attached at registration time.
 *
 * `preAction` reads these flags instead of comparing command names, so adding
 * or renaming commands does not silently change daemon routing behavior.
 */

import type { Command } from "commander";

/** Daemon routing hints declared on a command */
export interface DaemonBehavior {
  /** Command is a daemon management command; never connect to the daemon */
  exempt?: boolean;
  /** Command creates/selects sessions itself; do not auto-attach */
  skipAttach?: boolean;
}

const BEHAVIOR = Symbol("daemonBehavior");

type WithBehavior = { [BEHAVIOR]?: DaemonBehavior };

/** Attach daemon routing hints to a command */
export function setDaemonBehavior(command: Command, behavior: DaemonBehavior): void {
  (command as unknown as WithBehavior)[BEHAVIOR] = behavior;
}

/** Read daemon routing hints from a command (empty when unset) */
export function getDaemonBehavior(command: Command | undefined): DaemonBehavior {
  if (command === undefined) return {};
  return (command as unknown as WithBehavior)[BEHAVIOR] ?? {};
}

/** Hide a top-level compatibility alias and mark it deprecated in help */
export function markDeprecatedAlias(command: Command, group: string): void {
  // Commander has no public API on Command for hiding; `_hidden` is what Help reads.
  (command as unknown as { _hidden: boolean })._hidden = true;
  command.description(`${command.description()} (deprecated: use 'dap ${group} ${command.name()}')`);
}
