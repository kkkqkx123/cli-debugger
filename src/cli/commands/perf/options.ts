/**
 * Validation helpers for `dap perf` command options.
 *
 * The CLI accepts capability-specific flags on a single `run` command. These
 * helpers keep parsing strict at the CLI boundary while leaving the shared
 * dispatcher tolerant for programmatic callers.
 */

import type { PerfCapability } from "../../../perf/catalog/index.js";
import { PerfError, PerfErrorCode } from "../../../perf/errors.js";

/** Option bag as received by commander actions */
export type PerfOptionBag = Record<string, unknown>;

/**
 * camelCase option keys for every capability-specific flag on `dap perf run`.
 *
 * Keep this list in sync with the `.option()` calls in `run.ts`. Shared target
 * flags (`--pid`, `--port`, `--format`, ...) are intentionally excluded.
 */
export const PERF_RUN_FLAG_KEYS: Readonly<Record<string, string>> = {
  "--duration": "duration",
  "--interval": "interval",
  "--top": "top",
  "--live": "live",
  "--file": "file",
  "--log": "log",
  "--settings": "settings",
  "--event": "event",
  "--cmd": "cmd",
  "--only-deadlocks": "onlyDeadlocks",
  "--samples": "samples",
  "--tool": "tool",
  "--mode": "mode",
  "--command": "command",
  "--capture": "capture",
  "--baseline-file": "baselineFile",
  "--out": "out",
  "--dir": "dir",
  "--bench-time": "benchTime",
  "--profiles": "profiles",
  "--folded": "folded",
  "--pprof": "pprof",
  "--url": "url",
  "--server": "server",
  "--app": "app",
  "--app-name": "appName",
  "--symbolize": "symbolize",
  "--binary": "binary",
  "--debuginfod-url": "debuginfodUrl",
  "--symbol": "symbol",
  "--script-format": "scriptFormat",
  "--tracer": "tracer",
};

/** Output formats accepted by perf commands */
export const PERF_FORMATS = ["text", "json", "md", "markdown", "html"] as const;

/** Reject an unsupported --format value instead of silently falling back */
export function assertPerfFormat(format: unknown): void {
  if (typeof format !== "string" || format.trim() === "") {
    return;
  }
  const normalized = format.trim().toLowerCase();
  if (!(PERF_FORMATS as readonly string[]).includes(normalized)) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Unsupported --format '${format}'`,
      [`Use one of: ${PERF_FORMATS.join(", ")}.`],
    );
  }
}

/** Reject a value outside an enumerated set */
export function assertPerfEnum(
  label: string,
  value: unknown,
  allowed: readonly string[],
): void {
  if (value === undefined || value === "") {
    return;
  }
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new PerfError(
      PerfErrorCode.InvalidInput,
      `Unsupported ${label} '${String(value)}'`,
      [`Use one of: ${allowed.join(", ")}.`],
    );
  }
}

/**
 * Reject capability-specific flags that the selected capability does not
 * declare in its catalog entry.
 *
 * The catalog is the single source of truth: if a flag is not listed under
 * `PerfCapability.options`, the capability does not consume it.
 */
export function validateCapabilityFlags(
  capability: PerfCapability,
  options: PerfOptionBag,
): void {
  const supported = new Set((capability.options ?? []).map((option) => option.flag));
  const unsupported = Object.entries(PERF_RUN_FLAG_KEYS)
    .filter(([flag, key]) => {
      if (supported.has(flag)) {
        return false;
      }
      const value = options[key];
      return value !== undefined && value !== false && !(Array.isArray(value) && value.length === 0);
    })
    .map(([flag]) => flag);

  if (unsupported.length === 0) {
    return;
  }

  const supportedList = [...supported];
  const verb = unsupported.length === 1 ? "is" : "are";
  throw new PerfError(
    PerfErrorCode.InvalidInput,
    `${unsupported.join(", ")} ${verb} not supported by '${capability.name}'`,
    [
      supportedList.length > 0
        ? `Supported options for ${capability.name}: ${supportedList.join(", ")}.`
        : `${capability.name} takes no capability-specific options.`,
      `Run \`dap perf agent ${capability.name}\` for the capability schema.`,
    ],
  );
}

/**
 * Reject multiple primary target selectors.
 *
 * `--session` is allowed alongside `--pid/--port/--name/--endpoint` because it
 * supplies session context; it is not counted as a primary selector.
 */
export function validateTargetSelection(options: PerfOptionBag): void {
  const primary = ["jmx", "remote", "pid", "port", "name", "endpoint"].filter(
    (key) => options[key] !== undefined,
  );
  if (primary.length <= 1) {
    return;
  }
  throw new PerfError(
    PerfErrorCode.InvalidInput,
    `Conflicting perf targets: ${primary.map((key) => `--${key}`).join(", ")}`,
    ["Pass exactly one of --pid, --port, --name, --endpoint, --jmx or --remote."],
  );
}