/**
 * Built-in tool definition consistency
 *
 * Every registered command tool must carry the same overhead level that
 * security.ts enforces, so a new tool cannot silently fall back to the
 * default "medium" gate.
 */

import { describe, expect, it } from "vitest";
import "../registration.js";
import { DEFAULT_TOOLS } from "../registration.js";
import { getPerfTool } from "../../registry.js";
import { OVERHEAD_LEVELS } from "../../security.js";

describe("built-in perf tool definitions", () => {
  it("registers every default tool", () => {
    expect(DEFAULT_TOOLS.length).toBeGreaterThan(20);
    for (const definition of DEFAULT_TOOLS) {
      expect(getPerfTool(definition.name), definition.name).toBeDefined();
    }
  });

  it("keeps the security overhead table aligned with registrations", () => {
    for (const definition of DEFAULT_TOOLS) {
      const expected = definition.overhead ?? "medium";
      expect(OVERHEAD_LEVELS[definition.name], definition.name).toBe(expected);
    }
  });
});