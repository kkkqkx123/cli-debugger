/**
 * Shared helpers for DAP adapter hosting E2E scenarios.
 *
 * Every probe is best effort: scenarios skip when an adapter or
 * toolchain is missing instead of failing the suite. Adapter launch
 * commands come from PATH probing or an explicit environment override
 * (JSON array preferred, whitespace split as fallback).
 */

import { spawnSync } from "node:child_process";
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

/**
 * Read an adapter launch command from an environment variable.
 *
 * Accepts a JSON array (recommended, supports quoted arguments) or a
 * whitespace-separated string. `{port}` tokens inside the command are
 * replaced by the hosting layer at spawn time.
 */
export function adapterCommandFromEnv(envVar: string): string[] | null {
  const raw = process.env[envVar];
  if (raw === undefined || raw.trim() === "") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((entry) => typeof entry === "string")
    ) {
      return parsed as string[];
    }
  } catch {
    // Not JSON: fall through to a whitespace split.
  }
  const parts = raw.trim().split(/\s+/);
  return parts.length > 0 ? parts : null;
}

/** Write a temporary file and return its absolute path */
export async function writeTempFile(
  prefix: string,
  name: string,
  content: string,
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, name);
  await fs.writeFile(file, content, "utf8");
  return file;
}
