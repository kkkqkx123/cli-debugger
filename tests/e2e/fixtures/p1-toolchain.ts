/**
 * Shared helpers for P1 language toolchain E2E scenarios.
 *
 * Every helper is best-effort: scenarios probe the command first and skip
 * when a toolchain is missing instead of failing the suite.
 */

import { spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Check whether a command is resolvable on PATH */
export function hasCommand(command: string): boolean {
  return (
    spawnSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" })
      .status === 0
  );
}

/** Sleep for the given number of milliseconds */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Write a temporary script and return its absolute path */
export async function writeTempScript(
  prefix: string,
  name: string,
  content: string,
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, name);
  await fs.writeFile(file, content, "utf8");
  return file;
}

/** Stop a child process if it is still running */
export function stopChild(child: ChildProcess | null): void {
  if (child !== null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore
    }
  }
}
