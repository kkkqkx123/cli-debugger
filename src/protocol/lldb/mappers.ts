/**
 * Pure mapping helpers converting LLDB API shapes into the unified debug
 * domain types. Extracted from `LLDBClient` to keep the client focused on
 * protocol orchestration.
 */

import type { ThreadInfo, StackFrame, Variable, DebugEvent } from "../../types/debug.js";
import type { LLDBThreadInfo, LLDBStackFrame, LLDBVariable } from "./types.js";

export function mapLldbThread(t: LLDBThreadInfo): ThreadInfo {
  return {
    id: String(t.id),
    name: t.name,
    state: t.state,
    status: t.stopReason,
    isSuspended: t.state === "stopped" || t.state === "suspended",
    isDaemon: false,
    priority: 0,
    createdAt: new Date(),
  };
}

export function mapLldbFrame(f: LLDBStackFrame): StackFrame {
  return {
    id: String(f.id),
    location: f.location,
    method: f.method,
    line: f.line,
    isNative: true, // LLDB is always native
  };
}

export function mapLldbVariable(v: LLDBVariable): Variable {
  return {
    name: v.name,
    type: v.type,
    value: v.value,
    isPrimitive:
      !v.isPointer && !v.isArray && !v.isStruct && v.numChildren === 0,
    isNull: v.isNil,
  };
}

export function mapLldbEventType(type: string, description = ""): DebugEvent["type"] {
  const detail = `${type} ${description}`.toLowerCase();
  switch (type) {
    case "stopped":
      if (detail.includes("breakpoint")) return "breakpoint";
      if (detail.includes("step") || detail.includes("plan")) return "step";
      if (detail.includes("signal") || detail.includes("exception") || detail.includes("crash")) {
        return "exception";
      }
      return "stopped";
    case "stepping":
      return "step";
    case "breakpoint":
      return "breakpoint";
    case "step":
      return "step";
    case "pause":
    case "suspended":
      return "pause";
    case "crashed":
    case "signal":
    case "exception":
      return "exception";
    case "exited":
    case "terminated":
      return "terminated";
    default:
      return "stopped";
  }
}
