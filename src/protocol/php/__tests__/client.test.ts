/**
 * Unit tests for PhpClient
 *
 * PhpClient extends BaseDAPClient which provides the full DAP protocol
 * implementation. These tests verify the php-specific launch config
 * validation and construction logic. The DAP transport layer is tested
 * separately in the DAP transport tests.
 */

import { describe, it, expect } from "vitest";
import { PhpClient, parsePhpLaunchConfig } from "../client.js";
import type { DebugConfig } from "../../../types/config.js";

describe("PhpClient", () => {
  const baseConfig: DebugConfig = {
    protocol: "php",
    host: "127.0.0.1",
    port: 9003,
    timeout: 5000,
  };

  describe("construction", () => {
    it("should create a PhpClient with default config", () => {
      const client = new PhpClient(baseConfig);
      expect(client).toBeInstanceOf(PhpClient);
      expect(client.protocolName()).toBe("php");
      expect(client.supportedLanguages()).toEqual(["php"]);
      expect(client.isConnected()).toBe(false);
    });

    it("should apply schema defaults to the launch config", () => {
      const client = new PhpClient(baseConfig);
      expect(client.launchConfig.type).toBe("php");
      expect(client.launchConfig.request).toBe("attach");
    });

    it("should merge a custom launch config over the defaults", () => {
      const client = new PhpClient({
        ...baseConfig,
        launchConfig: { request: "launch", log: true },
      } as DebugConfig);
      expect(client.launchConfig.request).toBe("launch");
      expect(client.launchConfig.log).toBe(true);
      expect(client.launchConfig.type).toBe("php");
    });

    it("should keep passthrough fields from the launch config", () => {
      const client = new PhpClient({
        ...baseConfig,
        launchConfig: { hostname: "localhost", xdebugSettings: { max_children: 32 } },
      } as DebugConfig);
      expect(client.launchConfig["xdebugSettings"]).toEqual({ max_children: 32 });
    });

    it("should reject unknown adapter types", () => {
      const config = { ...baseConfig, launchConfig: { type: "go" } } as DebugConfig;
      expect(() => new PhpClient(config)).toThrow(/Invalid php launchConfig/);
    });

    it("should reject unknown request kinds", () => {
      const config = { ...baseConfig, launchConfig: { request: "reboot" } } as DebugConfig;
      expect(() => new PhpClient(config)).toThrow(/request/);
    });
  });

  describe("parsePhpLaunchConfig", () => {
    it("returns defaults for missing or null input", () => {
      const fromUndefined = parsePhpLaunchConfig(undefined);
      const fromNull = parsePhpLaunchConfig(null);
      expect(fromUndefined.type).toBe("php");
      expect(fromNull.type).toBe("php");
      expect(fromUndefined.request).toBe("attach");
    });

    it("reports the failing field in the error message", () => {
      expect(() => parsePhpLaunchConfig({ log: "yes" })).toThrow(/log/);
    });
  });

  describe("version", () => {
    it("should fall back to base metadata when the target is unreachable", async () => {
      // Not connected: the runtime version probe cannot run and must not throw
      const client = new PhpClient(baseConfig);
      const version = await client.version();
      expect(version.runtimeName).toBe("php");
      expect(version.runtimeVersion).toBe("N/A");
      expect(version.protocolVersion).toBe("1.0.0");
    });

    it("should not throw when version is probed repeatedly before connect", async () => {
      const client = new PhpClient(baseConfig);
      await expect(client.version()).resolves.toBeDefined();
      await expect(client.version()).resolves.toBeDefined();
    });
  });

  describe("capabilities", () => {
    it("should report standard DAP capabilities", async () => {
      const client = new PhpClient(baseConfig);
      const caps = await client.capabilities();
      expect(caps.supportsThreads).toBe(true);
      expect(caps.supportsStack).toBe(true);
      expect(caps.supportsBreakpoints).toBe(true);
    });
  });
});
