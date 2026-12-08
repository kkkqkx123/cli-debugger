/**
 * Shared CLI formatter cases
 *
 * Small deterministic inputs reused across formatter tests.
 * Keeps large object literals out of the test bodies.
 */

import type { AutoContext } from "../../session/manager.js";

/** Full context covering every rendered section */
export function fullContext(): AutoContext {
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
    location: { file: "App.java", line: 42, method: "App.main" },
    sourceContext: [">   42|   int x = 42;", "    43|   int y = x + 1;"],
    locals: [
      { name: "count", type: "int", value: 42, isPrimitive: true, isNull: false },
      { name: "name", type: "string", value: "hello", isPrimitive: true, isNull: false },
    ],
    stack: [
      { id: "1", method: "App.main", location: "App.java", line: 42, isNative: false },
      { id: "2", method: "App.run", location: "App.java", line: 10, isNative: false },
    ],
    output: ["hello world"],
    threads: [
      {
        id: "1",
        name: "main",
        state: "RUNNING",
        status: "running",
        isSuspended: true,
        isDaemon: false,
        priority: 5,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: "2",
        name: "worker",
        state: "RUNNING",
        status: "running",
        isSuspended: false,
        isDaemon: false,
        priority: 5,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ],
    breakpoints: [{ id: "bp-1", location: "App.java:42", enabled: true, hitCount: 3 }],
  };
}

/** Locals carrying secrets for redaction matrix tests */
export function sensitiveLocals(): AutoContext["locals"] {
  return [
    { name: "dbPassword", type: "string", value: "s3cret-value", isPrimitive: true, isNull: false },
    { name: "apiToken", type: "string", value: "token-abc", isPrimitive: true, isNull: false },
    { name: "count", type: "int", value: 7, isPrimitive: true, isNull: false },
  ];
}

/** Content-shaped secrets embedded in plain strings */
export function sensitiveContent(): string[] {
  return ["connect ?password=s3cret-value done", "token: bearer abc123 end"];
}

/** Overlong value for truncation boundary tests */
export function longString(length = 1200): string {
  return "x".repeat(length);
}

/** Table inputs with pipes and newlines needing stable rendering */
export function specialTable(): { headers: string[]; rows: string[][] } {
  return {
    headers: ["Name", "Value"],
    rows: [
      ["a|b", "x\ny"],
      ["plain", "42"],
    ],
  };
}
