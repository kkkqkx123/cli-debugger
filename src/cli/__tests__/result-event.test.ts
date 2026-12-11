import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { toMachineKey, writeResult } from "../formatter.js";

const stdoutWrite = vi.fn();
beforeEach(() => {
  stdoutWrite.mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation(stdoutWrite);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("toMachineKey", () => {
  it("converts labels with spaces to camelCase", () => {
    expect(toMachineKey("Protocol Version")).toBe("protocolVersion");
    expect(toMachineKey("Dropped events")).toBe("droppedEvents");
    expect(toMachineKey("Stop event")).toBe("stopEvent");
  });

  it("normalizes acronyms and single words", () => {
    expect(toMachineKey("PID")).toBe("pid");
    expect(toMachineKey("Output")).toBe("output");
    expect(toMachineKey("version")).toBe("version");
  });

  it("never emits a key containing whitespace", () => {
    expect(toMachineKey("Poll errors")).not.toContain(" ");
  });
});

describe("writeResult json events", () => {
  it("emits a typed result event without space-containing keys", () => {
    writeResult("Protocol Version", 1, "json");
    const raw = stdoutWrite.mock.calls.map((call: unknown[]) => String(call[0])).join("");
    const parsed = JSON.parse(raw) as { type?: string; key?: string; value?: unknown };
    expect(parsed.type).toBe("result");
    expect(parsed.key).toBe("protocolVersion");
    expect(parsed.value).toBe(1);
    expect(raw).not.toContain('"Protocol Version"');
  });
});
