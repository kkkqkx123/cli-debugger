/**
 * Tests for js-debug launch spec construction (managed node target)
 */

import { describe, it, expect } from "vitest";
import type { DebugConfig } from "../../types/config.js";
import { buildLaunchSpec } from "../launch.js";
import { resolveCdpPort } from "../../protocol/js-debug/adapter.js";

const jsBase = (overrides: Record<string, unknown> = {}): DebugConfig =>
  ({
    protocol: "js-debug",
    host: "127.0.0.1",
    port: 9229,
    timeout: 30000,
    program: "/work/app.js",
    ...overrides,
  }) as DebugConfig;

describe("js-debug launch specs", () => {
  it("builds the target spec with node --inspect on the inspector port", () => {
    const spec = buildLaunchSpec(jsBase());
    expect(spec).not.toBeNull();
    expect(spec!.command).toBe(process.execPath);
    expect(spec!.args[0]).toBe("--inspect=127.0.0.1:9229");
    expect(spec!.args[1]).toBe("/work/app.js");
  });

  it("returns null in attach mode (launch: false)", () => {
    expect(buildLaunchSpec(jsBase({ launch: false }))).toBeNull();
  });

  it("returns null when no program is configured (attach-only)", () => {
    const config = { ...jsBase(), program: undefined } as unknown as DebugConfig;
    expect(buildLaunchSpec(config)).toBeNull();
  });

  it("uses an explicit cdpPort for the target when configured", () => {
    const spec = buildLaunchSpec(jsBase({ cdpPort: 9500 }));
    expect(spec!.args[0]).toBe("--inspect=127.0.0.1:9500");
  });

  it("propagates launchArgs and cwd/env into the target spec", () => {
    const spec = buildLaunchSpec(
      jsBase({ launchArgs: ["--verbose"], cwd: "/work", env: { FOO: "1" } }),
    );
    expect(spec!.args).toContain("--verbose");
    expect(spec!.cwd).toBe("/work");
    expect(spec!.env).toEqual({ FOO: "1" });
  });

  it("uses the configured nodePath when present", () => {
    const spec = buildLaunchSpec(jsBase({ nodePath: "/custom/node" }));
    expect(spec!.command).toBe("/custom/node");
  });

  it("resolveCdpPort uses config.port as the inspector port without explicit config", () => {
    expect(resolveCdpPort(jsBase())).toBe(9229);
  });
});
