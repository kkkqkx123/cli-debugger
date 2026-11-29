/**
 * Tests for the js-debug CDP port resolution helpers
 */

import { describe, it, expect } from "vitest";
import { resolveCdpPort } from "../adapter.js";
import type { DebugConfig } from "../../../types/config.js";

const base = (overrides: Record<string, unknown> = {}): DebugConfig =>
  ({
    protocol: "js-debug",
    host: "127.0.0.1",
    port: 9229,
    timeout: 30000,
    ...overrides,
  }) as DebugConfig;

describe("resolveCdpPort", () => {
  it("derives cdpPort as port + 1000 by default", () => {
    expect(resolveCdpPort(base())).toBe(10229);
  });

  it("uses an explicit cdpPort when configured", () => {
    expect(resolveCdpPort(base({ cdpPort: 9300 }))).toBe(9300);
  });

  it("ignores invalid cdpPort values and falls back to the derived port", () => {
    expect(resolveCdpPort(base({ cdpPort: 0 }))).toBe(10229);
    expect(resolveCdpPort(base({ cdpPort: -1 }))).toBe(10229);
    expect(resolveCdpPort(base({ cdpPort: "9300" }))).toBe(10229);
    expect(resolveCdpPort(base({ cdpPort: 1.5 }))).toBe(10229);
  });
});
