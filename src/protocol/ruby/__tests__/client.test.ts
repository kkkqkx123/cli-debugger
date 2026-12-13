/**
 * Unit tests for RubyClient
 *
 * RubyClient extends BaseDAPClient which provides the full DAP protocol
 * implementation. These tests verify the ruby-specific launch config
 * validation and construction logic. The DAP transport layer is tested
 * separately in the DAP transport tests.
 */

import { describe, it, expect } from "vitest";
import { RubyClient, parseRubyLaunchConfig } from "../client.js";
import type { DebugConfig } from "../../../types/config.js";

describe("RubyClient", () => {
  const baseConfig: DebugConfig = {
    protocol: "ruby",
    host: "127.0.0.1",
    port: 1234,
    timeout: 5000,
  };

  describe("construction", () => {
    it("should create a RubyClient with default config", () => {
      const client = new RubyClient(baseConfig);
      expect(client).toBeInstanceOf(RubyClient);
      expect(client.protocolName()).toBe("ruby");
      expect(client.supportedLanguages()).toEqual(["ruby"]);
      expect(client.isConnected()).toBe(false);
    });

    it("should apply schema defaults to the launch config", () => {
      const client = new RubyClient(baseConfig);
      expect(client.launchConfig.type).toBe("ruby");
      expect(client.launchConfig.request).toBe("attach");
    });

    it("should merge a custom launch config over the defaults", () => {
      const client = new RubyClient({
        ...baseConfig,
        launchConfig: { request: "launch", stopOnEntry: true },
      } as DebugConfig);
      expect(client.launchConfig.request).toBe("launch");
      expect(client.launchConfig.stopOnEntry).toBe(true);
      expect(client.launchConfig.type).toBe("ruby");
    });

    it("should keep passthrough fields from the launch config", () => {
      const client = new RubyClient({
        ...baseConfig,
        launchConfig: { useLongFilenames: true, commandsOnAttach: [] },
      } as DebugConfig);
      expect(client.launchConfig.useLongFilenames).toBe(true);
      expect(client.launchConfig["commandsOnAttach"]).toEqual([]);
    });

    it("should reject unknown adapter types", () => {
      const config = { ...baseConfig, launchConfig: { type: "python" } } as DebugConfig;
      expect(() => new RubyClient(config)).toThrow(/Invalid ruby launchConfig/);
    });

    it("should reject unknown request kinds", () => {
      const config = { ...baseConfig, launchConfig: { request: "reboot" } } as DebugConfig;
      expect(() => new RubyClient(config)).toThrow(/request/);
    });
  });

  describe("parseRubyLaunchConfig", () => {
    it("returns defaults for missing or null input", () => {
      const fromUndefined = parseRubyLaunchConfig(undefined);
      const fromNull = parseRubyLaunchConfig(null);
      expect(fromUndefined.type).toBe("ruby");
      expect(fromNull.type).toBe("ruby");
      expect(fromUndefined.request).toBe("attach");
    });

    it("reports the failing field in the error message", () => {
      expect(() => parseRubyLaunchConfig({ stopOnEntry: "yes" })).toThrow(/stopOnEntry/);
    });
  });

  describe("version", () => {
    it("should fall back to base metadata when the target is unreachable", async () => {
      // Not connected: the runtime version probe cannot run and must not throw
      const client = new RubyClient(baseConfig);
      const version = await client.version();
      expect(version.runtimeName).toBe("ruby");
      expect(version.runtimeVersion).toBe("N/A");
      expect(version.protocolVersion).toBe("1.0.0");
    });

    it("should not throw when version is probed repeatedly before connect", async () => {
      const client = new RubyClient(baseConfig);
      await expect(client.version()).resolves.toBeDefined();
      await expect(client.version()).resolves.toBeDefined();
    });
  });

  describe("capabilities", () => {
    it("should report standard DAP capabilities", async () => {
      const client = new RubyClient(baseConfig);
      const caps = await client.capabilities();
      expect(caps.supportsThreads).toBe(true);
      expect(caps.supportsStack).toBe(true);
      expect(caps.supportsBreakpoints).toBe(true);
    });
  });
});
