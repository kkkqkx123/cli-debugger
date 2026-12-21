/**
 * Cross-format parity between CLI writers and SDK string renderers
 *
 * The same AutoContext must carry the same meaning in both layers.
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

import { writeContext } from "../formatter.js";
import { createFormat } from "../../sdk/format/index.js";
import { fullContext } from "./format-cases.js";

function cliJsonOutput(): Record<string, unknown> {
  const text = stdoutWrite.mock.calls.map((call) => String(call[0])).join("");
  const event = JSON.parse(text) as { type: string; context: Record<string, unknown> };
  expect(event.type).toBe("context");
  return event.context;
}

describe("CLI and SDK parity", () => {
  it("keeps location and counts consistent", () => {
    const ctx = fullContext();
    writeContext(ctx, "json", {});
    const payload = cliJsonOutput();
    const format = createFormat();
    const compact = format.context(ctx, {});
    expect(payload["location"]).toMatchObject({ file: "App.java", line: 42 });
    expect(compact).toContain("App.java");
    expect(compact).toContain("Variables:");
    expect(compact).toContain("Stack:");
    expect((payload["locals"] as unknown[]).length).toBe(2);
    expect(compact).toContain("count");
  });

  it("redacts secrets on both layers", () => {
    const ctx = fullContext();
    ctx.locals = [{ name: "dbPassword", type: "string", value: "s3cret-value", isPrimitive: true, isNull: false }];
    writeContext(ctx, "json", {});
    const payload = cliJsonOutput();
    expect(JSON.stringify(payload)).toContain("[redacted]");
    expect(JSON.stringify(payload)).not.toContain("s3cret-value");
    const format = createFormat();
    expect(format.variables(ctx.locals ?? [])).toContain("[redacted]");
    expect(format.variables(ctx.locals ?? [])).not.toContain("s3cret-value");
  });

  it("keeps JSON payloads parseable and free of text omission markers", () => {
    const ctx = fullContext();
    ctx.sourceContext = Array.from({ length: 50 }, (_, index) => `line ${index}`);
    writeContext(ctx, "json", { sourceLimit: 5 });
    const payload = cliJsonOutput();
    expect((payload["sourceContext"] as string[]).length).toBeLessThanOrEqual(5);
    expect(JSON.stringify(payload)).not.toContain("rows omitted");
    expect(JSON.stringify(payload)).not.toContain("lines omitted");
  });
});
