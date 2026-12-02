/**
 * Tests for py-spy dump parsing
 */

import { describe, expect, it } from "vitest";
import { parsePySpyDump } from "../python/pystack.js";

const DUMP = `Process 1234: python3 simple.py
Thread 1 (main): idle
    main (simple.py:20)
    <module> (simple.py:30)
Thread 2 (worker): running
    work (worker.py:10)
`;

describe("parsePySpyDump", () => {
  it("parses per-thread stacks", () => {
    const traces = parsePySpyDump(DUMP);
    expect(traces).toHaveLength(2);
    expect(traces[0]).toMatchObject({ threadId: 1, name: "main" });
    expect(traces[0]?.frames.length).toBe(2);
    expect(traces[0]?.frames[0]?.frame).toContain("simple.py:20");
  });

  it("fails on empty output", () => {
    expect(() => parsePySpyDump("")).toThrow();
  });
});
