/**
 * Pure mapping helpers converting Delve API shapes into the unified debug
 * domain types. Extracted from `DlvClient`.
 */

import type { ThreadInfo, StackFrame, Variable } from "../../types/debug.js";
import type { DlvGoroutine, DlvStackFrame, DlvVariable } from "./types.js";
import * as variableApi from "./api/variable.js";

export function goroutineToThreadInfo(g: DlvGoroutine): ThreadInfo {
  const funcName = g.userCurrentLoc.function?.name ?? "<unknown>";
  const isRunning = g.threadId > 0;

  return {
    id: String(g.id),
    name: funcName,
    state: isRunning ? "running" : "waiting",
    status: isRunning ? "running" : "waiting",
    isSuspended: !isRunning,
    isDaemon: g.systemStack,
    priority: 0,
    createdAt: new Date(),
  };
}

export function stackFrameToStackFrame(f: DlvStackFrame, index: number): StackFrame {
  return {
    id: String(index),
    location: `${f.file}:${f.line}`,
    method: f.function?.name ?? "<unknown>",
    line: f.line,
    isNative: f.systemStack,
  };
}

export function dlvVariableToVariable(v: DlvVariable): Variable {
  return {
    name: v.name,
    type: v.type,
    value: variableApi.parseVariableValue(v),
    isPrimitive: variableApi.isPrimitive(v),
    isNull: variableApi.isNil(v),
  };
}
