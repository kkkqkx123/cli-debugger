/**
 * Shared SDK format cases
 *
 * Mirrors the CLI cases without importing across layers.
 */

import type { AutoContext } from "../../../session/manager.js";
import type { BreakpointInfo, StackFrame, ThreadInfo, Variable } from "../../../types/debug.js";

/** Representative variables including secrets and long values */
export function caseVariables(): Variable[] {
  return [
    { name: "count", type: "int", value: 42, isPrimitive: true, isNull: false },
    { name: "name", type: "string", value: "hello", isPrimitive: true, isNull: false },
    { name: "dbPassword", type: "string", value: "s3cret-value", isPrimitive: true, isNull: false },
    { name: "data", type: "string", value: "x".repeat(1200), isPrimitive: true, isNull: false },
  ];
}

/** Representative stack with native marker coverage */
export function caseStack(): StackFrame[] {
  return [
    { id: "1", method: "App.main", location: "App.java", line: 42, isNative: false },
    { id: "2", method: "Native.run", location: "native", line: 0, isNative: true },
  ];
}

/** Two threads with opposite suspend states */
export function caseThreads(): ThreadInfo[] {
  const base = {
    state: "RUNNING",
    status: "running",
    isDaemon: false,
    priority: 5,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  } as const;
  return [
    { id: "1", name: "main", isSuspended: false, ...base },
    { id: "2", name: "worker", isSuspended: true, ...base },
  ];
}

/** Enabled and disabled breakpoints with condition text */
export function caseBreakpoints(): BreakpointInfo[] {
  return [
    { id: "bp-1", location: "App.java:42", enabled: true, hitCount: 3, condition: "i > 5" },
    { id: "bp-2", location: "App.java:50", enabled: false, hitCount: 0 },
  ];
}

/** Compact context for summary and section rendering */
export function caseContext(): AutoContext {
  return {
    thread: {
      id: "1",
      name: "main",
      state: "RUNNING",
      status: "running",
      isSuspended: true,
      isDaemon: false,
      priority: 5,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    },
    location: { file: "App.java", line: 42, method: "main" },
    sourceContext: ["a", "b", "c"],
    output: ["1", "2", "3"],
    locals: [{ name: "count", type: "int", value: 1, isPrimitive: true, isNull: false }],
    stack: [{ id: "1", method: "App.main", location: "App.java", line: 42, isNative: false }],
    threads: [{ id: "1", name: "main", state: "RUNNING", status: "running", isSuspended: true, isDaemon: false, priority: 5, createdAt: new Date("2026-01-01T00:00:00Z") }],
    breakpoints: [{ id: "bp-1", location: "App.java:42", enabled: true, hitCount: 0 }],
  };
}
