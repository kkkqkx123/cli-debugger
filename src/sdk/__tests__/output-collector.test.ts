/**
 * OutputCollector unit tests
 *
 * Covers protocol event shape normalization (eventTexts/inferStream), the
 * cross-source dedupe window, capacity trimming and every query accessor.
 */

import { describe, it, expect } from "vitest";
import { OutputCollector } from "../output.js";
import type { DebugEvent } from "../../types/debug.js";

function outputEvent(overrides: Partial<DebugEvent> = {}): DebugEvent {
  return {
    type: "output",
    threadId: "",
    location: "output",
    timestamp: new Date(),
    data: ["hello"],
    ...overrides,
  };
}

describe("OutputCollector", () => {
  it("pushes plain lines and reports size", () => {
    const collector = new OutputCollector();
    collector.push("one");
    collector.push("two", "stderr");
    expect(collector.size).toBe(2);
    expect(collector.query().map((l) => l.text)).toEqual(["one", "two"]);
  });

  it("ignores empty lines", () => {
    const collector = new OutputCollector();
    collector.push("");
    expect(collector.size).toBe(0);
  });

  it("accepts string, array and object event payloads", () => {
    const collector = new OutputCollector();
    collector.pushEvent(outputEvent({ data: "plain" }));
    collector.pushEvent(outputEvent({ data: ["a", null, "b"] }));
    collector.pushEvent(outputEvent({ data: { text: "from-text" } }));
    collector.pushEvent(outputEvent({ data: { output: "from-output" } }));
    collector.pushEvent(outputEvent({ data: 42 }));
    expect(collector.query().map((l) => l.text)).toEqual([
      "plain",
      "a",
      "b",
      "from-text",
      "from-output",
    ]);
  });

  it("infers stderr from stream or category fields", () => {
    const collector = new OutputCollector();
    collector.pushEvent(outputEvent({ data: { stream: "stderr", text: "s" } }));
    collector.pushEvent(outputEvent({ data: { category: "stderr", output: "c" } }));
    collector.pushEvent(outputEvent({ data: { text: "stdout-fallback" } }));
    const streams = collector.query().map((l) => l.stream);
    expect(streams).toEqual(["stderr", "stderr", "stdout"]);
  });

  it("honors an explicit event stream over inference", () => {
    const collector = new OutputCollector();
    collector.pushEvent(outputEvent({ stream: "stderr", data: ["err"] }));
    expect(collector.query({ stream: "stderr" })).toHaveLength(1);
    expect(collector.query({ stream: "stdout" })).toHaveLength(0);
  });

  it("suppresses duplicates from the opposite source within the window", () => {
    const collector = new OutputCollector();
    const at = new Date("2026-01-01T00:00:00Z");
    collector.push("dup", "stdout", at, "protocol");
    collector.push("dup", "stdout", at, "target");
    expect(collector.size).toBe(1);
    // Same source repeats are preserved.
    collector.push("dup", "stdout", at, "protocol");
    expect(collector.size).toBe(2);
  });

  it("keeps lines from both sources once the dedupe window has passed", () => {
    const collector = new OutputCollector();
    collector.push("dup", "stdout", new Date("2026-01-01T00:00:00Z"), "protocol");
    collector.push("dup", "stdout", new Date("2026-01-01T00:00:05Z"), "target");
    expect(collector.size).toBe(2);
  });

  it("trims the buffer to capacity, keeping the newest lines", () => {
    const collector = new OutputCollector(3);
    for (const n of ["1", "2", "3", "4", "5"]) {
      collector.push(n);
    }
    expect(collector.size).toBe(3);
    expect(collector.query().map((l) => l.text)).toEqual(["3", "4", "5"]);
  });

  it("supports stream, pattern and limit filters with tail semantics", () => {
    const collector = new OutputCollector();
    collector.push("a-error", "stderr");
    collector.push("b-out");
    collector.push("c-error", "stderr");
    collector.push("d-out");

    expect(collector.query({ stream: "stderr" }).map((l) => l.text)).toEqual(["a-error", "c-error"]);
    expect(collector.query({ pattern: "out" }).map((l) => l.text)).toEqual(["b-out", "d-out"]);
    expect(collector.query({ limit: 2 }).map((l) => l.text)).toEqual(["c-error", "d-out"]);
    expect(collector.query({ stream: "stderr", limit: 1 }).map((l) => l.text)).toEqual(["c-error"]);
  });

  it("removes cleared lines but keeps the rest", () => {
    const collector = new OutputCollector();
    collector.push("keep-1");
    collector.push("drop");
    collector.push("keep-2");
    const dropped = collector.query({ clear: true, pattern: "drop" });
    expect(dropped.map((l) => l.text)).toEqual(["drop"]);
    expect(collector.query().map((l) => l.text)).toEqual(["keep-1", "keep-2"]);
  });

  it("formats text with stripAnsi, redaction and maxLength", () => {
    const collector = new OutputCollector();
    collector.push("\x1b[31mred\x1b[0m secret-token=abcdef");

    const [formatted] = collector.query({ stripAnsi: true });
    expect(formatted!.text).not.toContain("\x1b");
    expect(formatted!.text).toContain("secret-token=[redacted]");

    const [truncated] = collector.query({ stripAnsi: true, maxLength: 10 });
    expect(truncated!.text).toContain("truncated, 27 chars total");

    const [raw] = collector.query({ redact: false, stripAnsi: false });
    expect(raw!.text).toContain("abcdef");
  });

  it("redacts home directory paths and query credentials in summaries", () => {
    const collector = new OutputCollector();
    collector.push("http://x/?password=hunter2 ok");
    const summary = collector.summary();
    expect(summary.lines).toBe(1);
    expect(summary.stdout).toBe(1);
    expect(summary.stderr).toBe(0);
    expect(summary.last).toContain("[redacted]");
    expect(summary.last).not.toContain("hunter2");
  });

  it("reports counts per stream in the summary", () => {
    const collector = new OutputCollector();
    collector.push("o1");
    collector.push("e1", "stderr");
    collector.push("e2", "stderr");
    const summary = collector.summary();
    expect(summary).toMatchObject({ lines: 3, stdout: 1, stderr: 2 });
  });

  it("drains everything and clears the buffer", () => {
    const collector = new OutputCollector();
    collector.push("one");
    collector.push("two");
    const drained = collector.drain();
    expect(drained).toHaveLength(2);
    expect(collector.size).toBe(0);
    collector.push("three");
    collector.clear();
    expect(collector.size).toBe(0);
    expect(collector.summary().lines).toBe(0);
  });

  it("snapshot returns plain text of recent lines without removing them", () => {
    const collector = new OutputCollector();
    collector.push("a");
    collector.push("b");
    expect(collector.snapshot(1)).toEqual(["b"]);
    expect(collector.size).toBe(2);
    expect(collector.snapshot()).toEqual(["a", "b"]);
  });
});
