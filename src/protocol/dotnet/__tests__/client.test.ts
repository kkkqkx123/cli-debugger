/**
 * Unit tests for DotnetClient
 *
 * DotnetClient extends BaseDAPClient which provides the full DAP protocol
 * implementation. These tests verify the dotnet-specific launch config
 * validation and construction logic. The DAP transport layer is tested
 * separately in the DAP transport tests.
 */

import { describe, it, expect } from "vitest";
import {
  DotnetClient,
  parseDotnetLaunchConfig,
} from "../client.js";
import type { DebugConfig } from "../../../types/config.js";

describe("DotnetClient", () => {
  const baseConfig: DebugConfig = {
    protocol: "dotnet",
    host: "127.0.0.1",
    port: 4711,
    timeout: 5000,
  };

  describe("construction", () => {
    it("should create a DotnetClient with default config", () => {
      const client = new DotnetClient(baseConfig);
      expect(client).toBeInstanceOf(DotnetClient);
      expect(client.protocolName()).toBe("dotnet");
      expect(client.supportedLanguages()).toEqual(["csharp", "dotnet"]);
      expect(client.isConnected()).toBe(false);
    });

    it("should apply schema defaults to the launch config", () => {
      const client = new DotnetClient(baseConfig);
      expect(client.launchConfig.type).toBe("coreclr");
      expect(client.launchConfig.request).toBe("attach");
      expect(client.launchConfig.justMyCode).toBe(true);
    });

    it("should merge a custom launch config over the defaults", () => {
      const client = new DotnetClient({
        ...baseConfig,
        launchConfig: { type: "coreclr", request: "launch", program: "hello.dll" },
      } as DebugConfig);
      expect(client.launchConfig.request).toBe("launch");
      expect(client.launchConfig.program).toBe("hello.dll");
      expect(client.launchConfig.justMyCode).toBe(true);
    });

    it("should keep passthrough fields from the launch config", () => {
      const client = new DotnetClient({
        ...baseConfig,
        launchConfig: { symbolOptions: { searchPaths: ["/opt/lib"] } },
      } as DebugConfig);
      expect(client.launchConfig["symbolOptions"]).toEqual({
        searchPaths: ["/opt/lib"],
      });
    });

    it("should reject unknown adapter types", () => {
      const config = { ...baseConfig, launchConfig: { type: "java" } } as DebugConfig;
      expect(() => new DotnetClient(config)).toThrow(/Invalid dotnet launchConfig/);
    });

    it("should reject unknown request kinds", () => {
      const config = { ...baseConfig, launchConfig: { request: "reboot" } } as DebugConfig;
      expect(() => new DotnetClient(config)).toThrow(/request/);
    });
  });

  describe("parseDotnetLaunchConfig", () => {
    it("returns defaults for missing or null input", () => {
      const fromUndefined = parseDotnetLaunchConfig(undefined);
      const fromNull = parseDotnetLaunchConfig(null);
      expect(fromUndefined.type).toBe("coreclr");
      expect(fromNull.type).toBe("coreclr");
      expect(fromUndefined.request).toBe("attach");
    });

    it("reports the failing field in the error message", () => {
      expect(() => parseDotnetLaunchConfig({ justMyCode: "yes" })).toThrow(/justMyCode/);
    });
  });

  describe("version", () => {
    it("should fall back to base metadata when the target is unreachable", async () => {
      // Not connected: the runtime version probe cannot run and must not throw
      const client = new DotnetClient(baseConfig);
      const version = await client.version();
      expect(version.runtimeName).toBe("dotnet");
      expect(version.runtimeVersion).toBe("N/A");
      expect(version.protocolVersion).toBe("1.0.0");
    });

    it("should not throw when version is probed repeatedly before connect", async () => {
      const client = new DotnetClient(baseConfig);
      await expect(client.version()).resolves.toBeDefined();
      await expect(client.version()).resolves.toBeDefined();
    });
  });

  describe("capabilities", () => {
    it("should report standard DAP capabilities", async () => {
      const client = new DotnetClient(baseConfig);
      const caps = await client.capabilities();
      expect(caps.supportsThreads).toBe(true);
      expect(caps.supportsStack).toBe(true);
      expect(caps.supportsLocals).toBe(true);
      expect(caps.supportsBreakpoints).toBe(true);
    });
  });
});
