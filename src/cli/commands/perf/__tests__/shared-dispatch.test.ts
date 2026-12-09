/**
 * CLI perf option -> dispatcher option contract tests
 */

import { describe, it, expect } from "vitest";
import { parseDurationMs, toDispatchOptions } from "../shared.js";

describe("parseDurationMs", () => {
  it("parses supported duration units", () => {
    expect(parseDurationMs("5000", 0)).toBe(5000);
    expect(parseDurationMs("5s", 0)).toBe(5000);
    expect(parseDurationMs("1500ms", 0)).toBe(1500);
    expect(parseDurationMs("2m", 0)).toBe(120000);
    expect(parseDurationMs("1h", 0)).toBe(3600000);
  });

  it("falls back on empty or invalid input", () => {
    expect(parseDurationMs(undefined, 8000)).toBe(8000);
    expect(parseDurationMs("  ", 8000)).toBe(8000);
    expect(parseDurationMs("abc", 8000)).toBe(8000);
  });
});

describe("toDispatchOptions", () => {
  it("maps well-formed options", () => {
    const options = toDispatchOptions(
      {
        duration: "5s",
        interval: "1000",
        top: "10",
        event: "cpu",
        capture: "cpu",
        mode: "wall",
        cmd: "python app.py",
      },
      "json",
    );
    expect(options.durationMs).toBe(5000);
    expect(options.intervalMs).toBe(1000);
    expect(options.top).toBe(10);
    expect(options.event).toBe("cpu");
    expect(options.capture).toBe("cpu");
    expect(options.mode).toBe("wall");
    expect(options.cmd).toBe("python app.py");
    expect(options.checkupFormat).toBe("json");
  });

  it("drops empty strings and invalid enums", () => {
    const options = toDispatchOptions(
      { duration: "  ", interval: "", top: "", event: "bogus", capture: "nope", mode: "bad" },
      "text",
    );
    expect(options.durationMs).toBeUndefined();
    expect(options.intervalMs).toBeUndefined();
    expect(options.top).toBeUndefined();
    expect(options.event).toBeUndefined();
    expect(options.capture).toBeUndefined();
    expect(options.mode).toBeUndefined();
    expect(options.checkupFormat).toBe("json");
  });
});
