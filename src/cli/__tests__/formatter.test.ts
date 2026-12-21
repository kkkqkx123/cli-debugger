/**
 * Tests for CLI Formatter Module
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock process.stdout/stderr write before importing
const stdoutWrite = vi.fn();
const stderrWrite = vi.fn();
beforeEach(() => {
  stdoutWrite.mockClear();
  stderrWrite.mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation(stdoutWrite);
  vi.spyOn(process.stderr, "write").mockImplementation(stderrWrite);
});
afterEach(() => {
  vi.restoreAllMocks();
});

import {
  writeContext,
  writeMessage,
  writeError,
  writeCliError,
  writeSuccess,
  writeResult,
  writeSummary,
  writeTable,
  stripAnsi,
  summarizeContext,
} from "../formatter.js";
import { APIError, ErrorType, ErrorCodes } from "../../protocol/errors.js";

describe("CLI Formatter", () => {
  describe("writeMessage", () => {
    it("should write a message in text mode", () => {
      writeMessage("hello", "text");
      expect(stdoutWrite).toHaveBeenCalledWith(expect.stringContaining("hello"));
    });

    it("should write a message in json mode", () => {
      writeMessage("hello", "json");
      expect(stdoutWrite).toHaveBeenCalledWith(expect.stringContaining("hello"));
    });
  });

  describe("writeError", () => {
    it("should write an error to stderr in text mode", () => {
      writeError("something went wrong", "text");
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining("something went wrong"));
      expect(stdoutWrite).not.toHaveBeenCalled();
    });

    it("should write an error to stderr in json mode", () => {
      writeError("err", "json");
      expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining("err"));
      expect(stdoutWrite).not.toHaveBeenCalled();
    });

    it("should include structured detail in json mode", () => {
      writeError("boom", "json", { type: "connection", code: "debugger.connection_failed", numericCode: 2001 });
      const output = stderrWrite.mock.calls.map((c: unknown[]) => String(c[0])).join("");
      expect(output).toContain('"errorType":"connection"');
      expect(output).toContain('"errorCode":2001');
      expect(output).toContain('"code":"debugger.connection_failed"');
    });

    it("should include structured detail in text mode", () => {
      writeError("boom", "text", { type: "input", code: "debugger.invalid_input", numericCode: 3002 });
      const output = stderrWrite.mock.calls.map((c: unknown[]) => String(c[0])).join("");
      expect(output).toContain("[input:debugger.invalid_input]");
    });
  });

  describe("writeCliError", () => {
    it("should map an APIError to a type-specific exit code", () => {
      writeCliError(new APIError(ErrorType.ConnectionError, ErrorCodes.ConnectionFailed, "no route"), "text");
      const output = stderrWrite.mock.calls.map((c: unknown[]) => String(c[0])).join("");
      expect(output).toContain("no route");
      expect(output).toContain("[connection:debugger.connection_failed]");
      expect(process.exitCode).toBe(2);
    });

    it("should default to exit code 1 for plain errors", () => {
      writeCliError(new Error("plain failure"), "text", "Prefix");
      const output = stderrWrite.mock.calls.map((c: unknown[]) => String(c[0])).join("");
      expect(output).toContain("Prefix: plain failure");
      expect(process.exitCode).toBe(1);
    });

    it("should emit errorCode/errorType fields in json mode", () => {
      writeCliError(new APIError(ErrorType.InputError, ErrorCodes.InvalidInput, "bad arg"), "json");
      const output = stderrWrite.mock.calls.map((c: unknown[]) => String(c[0])).join("");
      expect(output).toContain('"errorType":"input"');
      expect(output).toContain('"errorCode":3002');
      expect(process.exitCode).toBe(1);
    });
  });

  describe("writeSuccess", () => {
    it("should write a success in text mode", () => {
      writeSuccess("done", "text");
      expect(stdoutWrite).toHaveBeenCalledWith(expect.stringContaining("done"));
    });
  });

  describe("writeResult", () => {
    it("should write a result in text mode", () => {
      writeResult("key", "value", "text");
      expect(stdoutWrite).toHaveBeenCalledWith(expect.stringContaining("value"));
    });

    it("should write a result in json mode", () => {
      writeResult("count", 42, "json");
      expect(stdoutWrite).toHaveBeenCalledWith(expect.stringContaining("42"));
    });
  });

  describe("writeTable", () => {
    it("should write a table with headers and rows", () => {
      writeTable(["Name", "Value"], [["count", "42"], ["name", "hello"]], "text");
      const output = stdoutWrite.mock.calls.map((c: any) => c[0]).join("");
      expect(output).toContain("Name");
      expect(output).toContain("Value");
      expect(output).toContain("count");
    });

    it("should handle empty data", () => {
      writeTable(["Name"], [], "text");
      expect(stdoutWrite).toHaveBeenCalled();
    });

    it("should write table in json mode", () => {
      writeTable(["Name"], [["Alice"]], "json");
      expect(stdoutWrite).toHaveBeenCalledWith(expect.stringContaining("Alice"));
    });
  });

  describe("writeContext", () => {
    it("should write context with location", () => {
      writeContext(
        {
          location: { file: "App.java", line: 42, method: "App.main" },
          locals: [
            { name: "count", type: "int", value: 42, isPrimitive: true, isNull: false },
          ],
        },
        "text",
      );
      const output = stdoutWrite.mock.calls.map((c: any) => c[0]).join("");
      expect(output).toContain("App.java");
      expect(output).toContain("42");
      expect(output).toContain("count");
    });

    it("should write context without location", () => {
      writeContext({ locals: [] }, "text");
      const output = stdoutWrite.mock.calls.map((c: unknown[]) => String(c[0])).join("");
      expect(output).toContain("(none)");
    });

    it("should write context with threads", () => {
      writeContext(
        {
          threads: [
            { id: "1", name: "main", state: "RUNNING", status: "running", isSuspended: false, isDaemon: false, priority: 5, createdAt: new Date() },
          ],
        },
        "text",
      );
      const output = stdoutWrite.mock.calls.map((c: any) => c[0]).join("");
      expect(output).toContain("main");
    });

    it("should write context with source context", () => {
      writeContext(
        {
          location: { file: "App.java", line: 42, method: "App.main" },
          sourceContext: [">   42|   int x = 42;", "    43|   int y = x + 1;"],
        },
        "text",
      );
      const output = stdoutWrite.mock.calls.map((c: any) => c[0]).join("");
      expect(output).toContain("42|");
    });

    it("should write context with stack", () => {
      writeContext(
        {
          stack: [
            { id: "1", method: "App.main", location: "App.java", line: 42, isNative: false },
          ],
        },
        "text",
      );
      const output = stdoutWrite.mock.calls.map((c: any) => c[0]).join("");
      expect(output).toContain("App.main");
    });

    it("should write context in json mode", () => {
      writeContext(
        { location: { file: "App.java", line: 42, method: "main" } },
        "json",
      );
      expect(stdoutWrite).toHaveBeenCalledWith(expect.stringContaining("App.java"));
    });
  });
});
describe("Agent view options", () => {
  it("should strip ANSI codes", () => {
    expect(stripAnsi("\x1b[1mhello\x1b[0m")).toBe("hello");
  });

  it("should summarize context in one line", () => {
    const summary = summarizeContext({
      thread: { id: "1", name: "main", state: "RUNNING", status: "running", isSuspended: true, isDaemon: false, priority: 5, createdAt: new Date() },
      location: { file: "App.java", line: 42, method: "main" },
      stack: [{ id: "1", method: "App.main", location: "App.java", line: 42, isNative: false }],
      locals: [],
    });
    expect(summary).toContain("paused");
    expect(summary).toContain("App.java:42");
  });

  it("should write a summary in json mode", () => {
    writeSummary({ location: { file: "App.java", line: 1, method: "m" } }, "json");
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain('"type":"summary"');
  });

  it("should filter context sections by fields", () => {
    writeContext(
      {
        location: { file: "App.java", line: 42, method: "main" },
        locals: [{ name: "count", type: "int", value: 1, isPrimitive: true, isNull: false }],
      },
      "json",
      { fields: ["location"] },
    );
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("App.java");
    expect(output).not.toContain("count");
  });

  it("should limit locals and filter by pattern", () => {
    writeContext(
      {
        locals: [
          { name: "count", type: "int", value: 1, isPrimitive: true, isNull: false },
          { name: "name", type: "string", value: "x", isPrimitive: true, isNull: false },
        ],
      },
      "json",
      { localsLimit: 1 },
    );
    let output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("count");
    expect(output).not.toContain('"name": "name"');
    stdoutWrite.mockClear();
    writeContext(
      {
        locals: [
          { name: "count", type: "int", value: 1, isPrimitive: true, isNull: false },
          { name: "name", type: "string", value: "x", isPrimitive: true, isNull: false },
        ],
      },
      "json",
      { pattern: "count" },
    );
    output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("count");
    expect(output).not.toContain('"name": "name"');
  });

  it("should limit table rows and filter by pattern", () => {
    writeTable(["ID", "Name"], [["1", "main"], ["2", "worker"]], "json", { limit: 1 });
    let output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("main");
    expect(output).not.toContain("worker");
    stdoutWrite.mockClear();
    writeTable(["ID", "Name"], [["1", "main"], ["2", "worker"]], "json", { pattern: "work" });
    output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("worker");
    expect(output).not.toContain("main");
  });

  it("should omit colors when noColor is set", () => {
    writeContext(
      { location: { file: "App.java", line: 42, method: "main" } },
      "text",
      { noColor: true },
    );
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("App.java");
    expect(output).not.toContain("\x1b[");
  });

  it("should control source and output lines independently", () => {
    const ctx = {
      sourceContext: ["a", "b", "c"],
      output: ["1", "2", "3"],
    };
    writeContext(ctx, "json", { sourceLimit: 1, outputLimit: 2 });
    let payload = JSON.parse(stdoutWrite.mock.calls.map((c: any) => String(c[0])).join(""));
    expect(payload.context.sourceContext).toEqual(["a"]);
    expect(payload.context.output).toEqual(["1", "2"]);
    stdoutWrite.mockClear();
    writeContext(ctx, "json", { outputLimit: 1 });
    payload = JSON.parse(stdoutWrite.mock.calls.map((c: any) => String(c[0])).join(""));
    expect(payload.context.sourceContext).toEqual(["a"]);
  });

  it("should append an omitted marker for truncated text tables", () => {
    writeTable(["ID", "Name"], [["1", "main"], ["2", "worker"]], "text", { limit: 1 });
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("main");
    expect(output).toContain("rows omitted");
  });

  it("should respect per-call noColor for summaries", () => {
    const ctx = { location: { file: "App.java", line: 1, method: "m" } };
    writeSummary(ctx, "text", true);
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).not.toContain("\x1b[");
  });

  it("should tag messages with a type in json mode", () => {
    writeMessage("hello", "json");
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain('"type":"message"');
    expect(output).toContain("hello");
  });

  it("should redact secret variable values", () => {
    const locals = [
      { name: "dbPassword", type: "string", value: "s3cret", isPrimitive: true, isNull: false },
    ];
    writeContext({ locals }, "json", {});
    let output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("[redacted]");
    expect(output).not.toContain("s3cret");
    stdoutWrite.mockClear();
    writeContext({ locals }, "json", { redact: false });
    output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("s3cret");
  });

  it("should honor per-write value length caps", () => {
    const locals = [
      { name: "data", type: "string", value: "abcdefgh", isPrimitive: true, isNull: false },
    ];
    writeContext({ locals }, "json", { maxValueLength: 4 });
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("truncated");
    expect(output).not.toContain("abcdefgh");
  });

  it("should enrich summaries with top frame and breakpoint ids", () => {
    const ctx = {
      thread: { id: "1", name: "main", state: "RUNNING", status: "running", isSuspended: true, isDaemon: false, priority: 5, createdAt: new Date() },
      stack: [{ id: "1", method: "App.main", location: "App.java", line: 42, isNative: false }],
      breakpoints: [{ id: "bp-1", location: "App.java:42", enabled: true, hitCount: 0 }],
    };
    const text = summarizeContext(ctx);
    expect(text).toContain("top=App.main@App.java:42");
    expect(text).toContain("breakpointIds=bp-1");
    stdoutWrite.mockClear();
    writeSummary(ctx, "json");
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain('"top":"App.main@App.java:42"');
    expect(output).toContain('"breakpointIds":["bp-1"]');
  });
});

describe("Formatter hardening", () => {
  it("emits parseable JSON without text omission markers", () => {
    writeContext(
      {
        sourceContext: Array.from({ length: 40 }, (_, index) => `line ${index}`),
        locals: [{ name: "count", type: "int", value: 1, isPrimitive: true, isNull: false }],
      },
      "json",
      { sourceLimit: 4 },
    );
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    const parsed = JSON.parse(output) as { context: { sourceContext: string[] } };
    expect(parsed.context.sourceContext.length).toBeLessThanOrEqual(4);
    expect(output).not.toContain("rows omitted");
    expect(output).not.toContain("lines omitted");
  });

  it("redacts credential query fragments in content", () => {
    writeContext({ output: ["connect ?password=s3cret done"] }, "json", {});
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    expect(output).toContain("[redacted]");
    expect(output).not.toContain("s3cret");
  });

  it("honors the global no-color control", async () => {
    const formatter = await import("../formatter.js");
    formatter.setFormatControl({ noColor: true });
    try {
      writeContext({ location: { file: "App.java", line: 1, method: "m" } }, "text", {});
      const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
      expect(output).not.toContain("\x1b[");
    } finally {
      formatter.setFormatControl({});
    }
  });

  it("emits parseable JSON tables with pattern filtering", () => {
    writeTable(["ID", "Name"], [["1", "main"], ["2", "worker"]], "json", { pattern: "work" });
    const output = stdoutWrite.mock.calls.map((c: any) => String(c[0])).join("");
    const parsed = JSON.parse(output) as { rows: Array<Record<string, string>> };
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({ Name: "worker" });
  });
});
