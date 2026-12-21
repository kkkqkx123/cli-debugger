/**
 * JSON output mode emits a single unified NDJSON event per call
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const stdoutWrite = vi.fn();
beforeEach(() => {
  stdoutWrite.mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation(stdoutWrite);
});
afterEach(() => {
  vi.restoreAllMocks();
});

import { writeContext, writeTable, writeResult } from "../formatter.js";

function lastEvent(): Record<string, unknown> {
  const calls = stdoutWrite.mock.calls;
  const text = calls[calls.length - 1]![0] as string;
  return JSON.parse(text) as Record<string, unknown>;
}

describe("json output mode", () => {
  it("emits a typed context event", () => {
    writeContext({ thread: { id: "1", name: "main", isSuspended: true } } as never, "json");
    const evt = lastEvent();
    expect(evt["type"]).toBe("context");
    expect((evt["context"] as { thread?: { id: string } }).thread?.id).toBe("1");
  });

  it("emits a typed table event", () => {
    writeTable(["Name"], [["Alice"]], "json");
    const evt = lastEvent();
    expect(evt["type"]).toBe("table");
    expect(evt["headers"]).toEqual(["Name"]);
    expect((evt["rows"] as Array<Record<string, string>>)[0]).toEqual({ Name: "Alice" });
  });

  it("emits a typed result event", () => {
    writeResult("count", 42, "json");
    const evt = lastEvent();
    expect(evt["type"]).toBe("result");
    expect(evt["key"]).toBe("count");
    expect(evt["value"]).toBe(42);
  });
});
