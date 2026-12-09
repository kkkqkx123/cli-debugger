/**
 * Process-tree stop helpers for E2E fixtures
 *
 * Wrapper commands (`go run`, `go test`, `dlv debug`) supervise a child
 * process, so signaling only the wrapper leaves the real target running as
 * an orphan. Spawning grouped (own process group on POSIX) and signaling
 * the negative pid covers the whole tree; Windows falls back to a
 * single-process kill, matching LocalCommandRunner behavior.
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

/** Whether process-group signaling is supported on this platform */
export function isGroupSignalingSupported(): boolean {
  return process.platform !== "win32";
}

/**
 * Spawn a fixture process in its own process group on POSIX so the whole
 * tree can be signaled later. Direct children behave exactly as before.
 */
export function spawnGrouped(
  command: string,
  args: string[],
  options: SpawnOptions = {},
): ChildProcess {
  return spawn(command, args, {
    ...options,
    windowsHide: true,
    detached: isGroupSignalingSupported(),
  });
}

/** Signal a process tree; falls back to a single-process signal on Windows */
export function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid !== undefined && isGroupSignalingSupported()) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Group already gone; fall through to a single-process signal
    }
  }
  child.kill(signal);
}

function withTimeout(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([
    promise.then(() => true),
    timeout,
  ]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Stop a fixture process tree gracefully, escalating to SIGKILL after the
 * grace period. Always resolves; already-exited processes are a no-op.
 */
export async function stopTree(
  child: ChildProcess | null | undefined,
  graceMs = 2000,
): Promise<void> {
  if (child === null || child === undefined) {
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.once("error", () => resolve());
  });
  try {
    signalTree(child, "SIGTERM");
  } catch {
    return;
  }
  if (await withTimeout(closed, graceMs)) {
    return;
  }
  try {
    signalTree(child, "SIGKILL");
  } catch {
    // Process already gone
  }
  await withTimeout(closed, 2000);
}
