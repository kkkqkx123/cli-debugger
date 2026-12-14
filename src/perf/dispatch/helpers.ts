/**
 * Shared helpers for perf capability handlers
 */

import { PerfError, PerfErrorCode } from "../errors.js";
import type { DispatchOptions } from "../dispatch.js";

export function requireCommand(
  capability: string,
  options: DispatchOptions,
): string[] {
  if (options.command === undefined || options.command.length === 0) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Capability '${capability}' requires a command`,
      ["Pass the command to wrap, e.g. ['python', 'app.py']."],
    );
  }
  return options.command;
}

export function requireOption(
  capability: string,
  key: string,
  value: string | undefined,
  hint: string,
): string {
  if (value === undefined || value.trim() === "") {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Capability '${capability}' requires ${key}`,
      [hint],
    );
  }
  return value;
}

/** Read a local input file for file-based, target-free capabilities */
export async function readRequiredText(
  capability: string,
  flag: string,
  path: string,
): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Capability '${capability}' cannot read ${flag}: ${path}`,
      ["Check that the file exists and is readable."],
      { cause: error },
    );
  }
}
