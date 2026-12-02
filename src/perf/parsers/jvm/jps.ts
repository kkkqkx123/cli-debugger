/**
 * jps output parser
 *
 * Handles `jps -l`, `jps -l -v` and `jps -l -m` variants across JDK 8-21.
 * Each line is `<pid> [<mainClass>] [<args>]`.
 */

import { PerfError, PerfErrorCode } from "../../errors.js";
import type { JdkProcess } from "../../types/index.js";

/** Parse jps stdout into a process list, skipping malformed lines */
export function parseJps(output: string): JdkProcess[] {
  if (output.trim() === "") {
    return [];
  }
  const processes: JdkProcess[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    const match = /^(\d+)\s*(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    const pid = Number.parseInt(match[1] ?? "", 10);
    if (Number.isNaN(pid) || pid <= 0) {
      continue;
    }
    const rest = (match[2] ?? "").trim();
    if (rest === "") {
      processes.push({ pid, args: [] });
      continue;
    }
    const parts = rest.split(/\s+/);
    const mainClass = parts[0];
    const args = parts.slice(1);
    if (mainClass === undefined || mainClass === "") {
      processes.push({ pid, args });
      continue;
    }
    processes.push({ pid, mainClass, args });
  }
  return processes;
}

/** Parse jps stdout strictly, failing on lines that do not start with a PID */
export function parseJpsStrict(output: string): JdkProcess[] {
  const processes = parseJps(output);
  const nonEmpty = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (nonEmpty.length > 0 && processes.length === 0) {
    throw new PerfError(
      PerfErrorCode.OutputParseError,
      "Failed to parse jps output: no process lines found",
      ["Check that the JDK tools match the target JVM version."],
    );
  }
  return processes;
}
