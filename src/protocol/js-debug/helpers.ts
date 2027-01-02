/**
 * Pure helper functions for the CDP/JS debug client: stop-reason mapping,
 * exception-filter normalization and "path:line" parsing. Extracted from
 * `CdpDebugClient` to keep protocol state handling in the client itself.
 */

import type { DebugEvent } from "../../types/debug.js";

export function mapStopReason(reason: string): DebugEvent["type"] {
  if (reason === "exception" || reason === "promiserejection") return "exception";
  if (reason === "step") return "step";
  if (reason === "breakpoint") return "breakpoint";
  return "stopped";
}

export function resolveExceptionFilter(requested: string): "all" | "uncaught" {
  const normalized = requested.toLowerCase();
  if (normalized === "all" || normalized === "raised" || normalized === "caught") {
    return "all";
  }
  return "uncaught";
}

/** Split a "path:line" location, honoring Windows drive letters */
export function parseLocation(location: string): { sourcePath: string; line: number } {
  const colonIndex = location.lastIndexOf(":");
  if (colonIndex === -1) {
    return { sourcePath: location, line: 1 };
  }
  const linePart = location.substring(colonIndex + 1);
  const line = Number.parseInt(linePart, 10);
  if (Number.isNaN(line)) {
    return { sourcePath: location, line: 1 };
  }
  return { sourcePath: location.substring(0, colonIndex), line };
}
