/**
 * Tests for the perf tool registry
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PerfError } from "../errors.js";
import type { PerfTool } from "../interface.js";
import {
  clearPerfTools,
  getPerfTool,
  hasPerfTool,
  listPerfToolNames,
  registerPerfTool,
  unregisterPerfTool,
} from "../registry.js";

function createTool(name: string): PerfTool {
  return {
    name,
    platforms: ["any"],
    overhead: "low",
    check: async () => ({ available: true, suggestions: [] }),
    run: async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
      durationMs: 0,
    }),
  };
}

describe("perf registry", () => {
  beforeEach(() => {
    clearPerfTools();
  });

  afterEach(() => {
    clearPerfTools();
  });

  it("registers and retrieves a tool", () => {
    const tool = createTool("jps");
    registerPerfTool("jps", tool);
    expect(hasPerfTool("jps")).toBe(true);
    expect(getPerfTool("jps")).toBe(tool);
    expect(listPerfToolNames()).toEqual(["jps"]);
  });

  it("rejects duplicate registration", () => {
    registerPerfTool("jps", createTool("jps"));
    expect(() => registerPerfTool("jps", createTool("jps"))).toThrow(PerfError);
  });

  it("rejects empty names", () => {
    expect(() => registerPerfTool("", createTool("empty"))).toThrow(PerfError);
  });

  it("unregisters a tool", () => {
    registerPerfTool("jps", createTool("jps"));
    expect(unregisterPerfTool("jps")).toBe(true);
    expect(unregisterPerfTool("jps")).toBe(false);
    expect(hasPerfTool("jps")).toBe(false);
  });
});