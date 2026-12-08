/**
 * Tests for SDK Format Module
 */

import { describe, it, expect } from "vitest";
import { createFormat } from "../index.js";
import type { Variable, StackFrame, ThreadInfo, BreakpointInfo, DebugEvent } from "../../../types/debug.js";

describe("Format Module", () => {
  const format = createFormat();

  // ─── Variable Formatting ───────────────────────────────────────────────────

  describe("variable", () => {
    it("should format a primitive variable", () => {
      const v: Variable = { name: "count", type: "int", value: 42, isPrimitive: true, isNull: false };
      expect(format.variable(v)).toBe("int count = 42");
    });

    it("should format a string variable", () => {
      const v: Variable = { name: "name", type: "string", value: "hello", isPrimitive: true, isNull: false };
      expect(format.variable(v)).toBe("string name = hello");
    });

    it("should format a null variable", () => {
      const v: Variable = { name: "obj", type: "Object", value: null, isPrimitive: false, isNull: true };
      expect(format.variable(v)).toBe("Object obj = null");
    });

    it("should truncate long values", () => {
      const longVal = "x".repeat(1000);
      const v: Variable = { name: "data", type: "string", value: longVal, isPrimitive: true, isNull: false };
      const result = format.variable(v, { truncate: true, maxValueLength: 50 });
      expect(result.length).toBeLessThan(longVal.length + 50);
      expect(result).toContain("[truncated");
    });

    it("should not truncate when truncate is false", () => {
      const longVal = "x".repeat(1000);
      const v: Variable = { name: "data", type: "string", value: longVal, isPrimitive: true, isNull: false };
      const result = format.variable(v, { truncate: false });
      expect(result).toContain(longVal);
    });
  });

  describe("variables", () => {
    it("should format multiple variables", () => {
      const vars: Variable[] = [
        { name: "count", type: "int", value: 42, isPrimitive: true, isNull: false },
        { name: "name", type: "string", value: "hello", isPrimitive: true, isNull: false },
      ];
      const result = format.variables(vars);
      expect(result).toContain("int count = 42");
      expect(result).toContain("string name = hello");
    });

    it("should handle empty variable list", () => {
      expect(format.variables([])).toContain("no variables");
    });
  });

  // ─── Stack Formatting ──────────────────────────────────────────────────────

  describe("stack", () => {
    it("should format stack frames", () => {
      const frames: StackFrame[] = [
        { id: "1", method: "App.main", location: "App.java", line: 42, isNative: false },
        { id: "2", method: "App.run", location: "App.java", line: 10, isNative: false },
      ];
      const result = format.stack(frames);
      expect(result).toContain("#0");
      expect(result).toContain("#1");
      expect(result).toContain("App.main");
      expect(result).toContain("App.java:42");
    });

    it("should mark native frames", () => {
      const frames: StackFrame[] = [
        { id: "1", method: "Native.func", location: "native", line: 0, isNative: true },
      ];
      const result = format.stack(frames);
      expect(result).toContain("[native]");
    });

    it("should handle empty stack", () => {
      expect(format.stack([])).toContain("empty stack");
    });
  });

  // ─── Thread Formatting ─────────────────────────────────────────────────────

  describe("threads", () => {
    it("should format thread list", () => {
      const threads: ThreadInfo[] = [
        { id: "1", name: "main", state: "RUNNING", status: "running", isSuspended: false, isDaemon: false, priority: 5, createdAt: new Date() },
        { id: "2", name: "worker", state: "SUSPENDED", status: "suspended", isSuspended: true, isDaemon: false, priority: 5, createdAt: new Date() },
      ];
      const result = format.threads(threads);
      expect(result).toContain("main");
      expect(result).toContain("worker");
      expect(result).toContain("SUSPENDED");
      expect(result).toContain("RUNNING");
    });

    it("should handle empty thread list", () => {
      expect(format.threads([])).toContain("no threads");
    });
  });

  // ─── Breakpoint Formatting ─────────────────────────────────────────────────

  describe("breakpoints", () => {
    it("should format breakpoint list", () => {
      const bps: BreakpointInfo[] = [
        { id: "bp-1", location: "App.java:42", enabled: true, hitCount: 3 },
        { id: "bp-2", location: "App.java:50", enabled: false, hitCount: 0 },
      ];
      const result = format.breakpoints(bps);
      expect(result).toContain("bp-1");
      expect(result).toContain("bp-2");
      expect(result).toContain("enabled");
      expect(result).toContain("disabled");
      expect(result).toContain("hits: 3");
    });

    it("should show condition when present", () => {
      const bps: BreakpointInfo[] = [
        { id: "bp-1", location: "App.java:42", enabled: true, hitCount: 0, condition: "i > 5" },
      ];
      const result = format.breakpoints(bps);
      expect(result).toContain("i > 5");
    });

    it("should handle empty breakpoint list", () => {
      expect(format.breakpoints([])).toContain("no breakpoints");
    });
  });

  // ─── Event Formatting ──────────────────────────────────────────────────────

  describe("event", () => {
    it("should format a debug event", () => {
      const event: DebugEvent = {
        type: "breakpoint",
        threadId: "1",
        location: "App.java:42",
        timestamp: new Date("2026-01-01T00:00:00Z"),
      };
      const result = format.event(event);
      expect(result).toContain("breakpoint");
      expect(result).toContain("thread=1");
      expect(result).toContain("App.java:42");
    });
  });

  // ─── JSON Formatting ───────────────────────────────────────────────────────

  describe("json", () => {
    it("should format data as JSON", () => {
      const result = format.json({ a: 1, b: "hello" });
      expect(result).toBe('{"a":1,"b":"hello"}');
    });

    it("should pretty-print JSON", () => {
      const result = format.json({ a: 1 }, true);
      expect(result).toContain("\n");
    });
  });

  // ─── Table Formatting ──────────────────────────────────────────────────────

  describe("table", () => {
    it("should format a table from headers and rows", () => {
      const result = format.table(["Name", "Value"], [["count", "42"], ["name", "hello"]]);
      expect(result).toContain("Name");
      expect(result).toContain("Value");
      expect(result).toContain("count");
      expect(result).toContain("hello");
    });

    it("should handle empty headers", () => {
      expect(format.table([], [])).toBe("");
    });
  });

  // ─── Text Formatting ───────────────────────────────────────────────────────

  describe("text", () => {
    it("should format null", () => {
      expect(format.text(null)).toBe("null");
    });

    it("should format undefined", () => {
      expect(format.text(undefined)).toBe("undefined");
    });

    it("should format strings", () => {
      expect(format.text("hello")).toBe("hello");
    });

    it("should format objects", () => {
      const result = format.text({ a: 1 });
      expect(result).toContain("a");
      expect(result).toContain("1");
    });

    it("should format numbers", () => {
      expect(format.text(42)).toBe("42");
    });
  });
});
describe("Agent list filtering", () => {
  const format = createFormat();

  it("should limit variables and filter by pattern", () => {
    const vars = [
      { name: "count", type: "int", value: 1, isPrimitive: true, isNull: false },
      { name: "name", type: "string", value: "x", isPrimitive: true, isNull: false },
    ];
    expect(format.variables(vars, { limit: 1 })).toContain("count");
    expect(format.variables(vars, { limit: 1 })).not.toContain("name =");
    expect(format.variables(vars, { pattern: "count" })).toContain("count");
    expect(format.variables(vars, { pattern: "count" })).not.toContain("name =");
    expect(format.variables(vars, { pattern: "zzz" })).toContain("no matches");
  });

  it("should limit stack frames and filter by method", () => {
    const frames = [
      { id: "1", method: "App.main", location: "App.java", line: 42, isNative: false },
      { id: "2", method: "App.run", location: "App.java", line: 10, isNative: false },
    ];
    expect(format.stack(frames, { limit: 1 })).toContain("App.main");
    expect(format.stack(frames, { limit: 1 })).not.toContain("App.run");
    expect(format.stack(frames, { pattern: "run" })).toContain("App.run");
    expect(format.stack(frames, { pattern: "run" })).not.toContain("App.main");
  });

  it("should summarize and render compact context", () => {
    const ctx = {
      thread: { id: "1", name: "main", state: "RUNNING", status: "running", isSuspended: true, isDaemon: false, priority: 5, createdAt: new Date() },
      location: { file: "App.java", line: 42, method: "main" },
      stack: [{ id: "1", method: "App.main", location: "App.java", line: 42, isNative: false }],
      locals: [{ name: "count", type: "int", value: 1, isPrimitive: true, isNull: false }],
    };
    expect(format.summary(ctx)).toContain("paused");
    expect(format.summary(ctx)).toContain("App.java:42");
    const compact = format.context(ctx, { fields: ["location"] });
    expect(compact).toContain("App.java");
    expect(compact).not.toContain("count");
  });

  it("should filter table rows by pattern and maxRows", () => {
    const out = format.table(["ID", "Name"], [["1", "main"], ["2", "worker"]], { pattern: "work" });
    expect(out).toContain("worker");
    expect(out).not.toContain("main");
    const limited = format.table(["ID", "Name"], [["1", "main"], ["2", "worker"]], { maxRows: 1 });
    expect(limited).toContain("rows omitted");
  });

  it("should redact secret values unless disabled", () => {
    const vars = [
      { name: "apiToken", type: "string", value: "abc123", isPrimitive: true, isNull: false },
    ];
    expect(format.variables(vars)).toContain("[redacted]");
    expect(format.variables(vars)).not.toContain("abc123");
    expect(format.variables(vars, { redact: false })).toContain("abc123");
  });

  it("should enrich summaries with top frame and breakpoint ids", () => {
    const ctx = {
      stack: [{ id: "1", method: "App.main", location: "App.java", line: 42, isNative: false }],
      breakpoints: [{ id: "bp-1", location: "App.java:42", enabled: true, hitCount: 0 }],
    };
    const out = format.summary(ctx);
    expect(out).toContain("top=App.main@App.java:42");
    expect(out).toContain("breakpointIds=bp-1");
  });

  it("should control source and output lines independently", () => {
    const ctx = { sourceContext: ["a", "b", "c"], output: ["1", "2", "3"] };
    const both = format.context(ctx, { sourceLimit: 1, outputLimit: 2 });
    expect(both).toContain("  a");
    expect(both).not.toContain("  b");
    expect(both).toContain("  1");
    const inherited = format.context(ctx, { outputLimit: 1 });
    expect(inherited).toContain("  a");
    expect(inherited).not.toContain("  b");
  });
});

describe("Format hardening", () => {
  const hardening = createFormat();

  it("supports color, indent and row aliases", () => {
    const vars = [{ name: "count", type: "int", value: 1, isPrimitive: true, isNull: false }];
    expect(hardening.variables(vars, { color: true })).toContain("\x1b[");
    expect(hardening.variables(vars, { indent: 1 }).startsWith("  ")).toBe(true);
    const out = hardening.table(["ID"], [["1"], ["2"]], { maxRows: 1 });
    expect(out).toContain("rows omitted");
    expect(hardening.table(["ID"], [["1"]], { limit: 1 })).toContain("1");
  });

  it("caps object values and array previews", () => {
    const longVar = { name: "data", type: "string", value: "y".repeat(900), isPrimitive: true, isNull: false };
    expect(hardening.variable(longVar, { maxValueLength: 10 })).toContain("truncated");
    const arrayVar = { name: "items", type: "list", value: ["a", "b", "c"], isPrimitive: false, isNull: false };
    expect(hardening.variable(arrayVar, { maxArrayPreview: 1 })).toContain("more items");
  });

  it("marks active threads and keeps table JSON parseable", () => {
    const threads = [
      { id: "1", name: "main", state: "RUNNING", status: "running", isSuspended: false, isDaemon: false, priority: 5, createdAt: new Date() },
    ];
    expect(hardening.threads(threads, { activeId: "1" })).toContain("*");
    expect(hardening.threads(threads)).not.toContain("*");
    expect(() => JSON.parse(hardening.json({ a: 1 }))).not.toThrow();
  });

  it("redacts nested objects without losing shape", () => {
    const nested = { name: "cfg", type: "object", value: { dbPassword: "x", nested: { apiKey: "y" } }, isPrimitive: false, isNull: false };
    const out = hardening.variable(nested);
    expect(out).toContain("[redacted]");
    expect(out).not.toContain('"x"');
    expect(hardening.variable(nested, { redact: false })).toContain("x");
  });
});
