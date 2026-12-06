import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import { resolveDebugConfig } from "../loader.js";

vi.mock("node:fs/promises");
vi.mock("../paths.js", () => ({
  getConfigPath: () => "/mock/config/path",
}));

describe("resolveDebugConfig", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("should fall back to defaults when no files or env exist", async () => {
    vi.mocked(fs.readFile).mockRejectedValue(new Error("File not found"));

    const config = await resolveDebugConfig();

    expect(config.protocol).toBe("jdwp");
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(5005);
    expect(config.timeout).toBe(30000);
  });

  it("should apply DEBUGGER_* environment variables", async () => {
    vi.mocked(fs.readFile).mockRejectedValue(new Error("File not found"));
    process.env["DEBUGGER_HOST"] = "10.0.0.1";
    process.env["DEBUGGER_PORT"] = "6006";

    const config = await resolveDebugConfig();

    expect(config.host).toBe("10.0.0.1");
    expect(config.port).toBe(6006);
  });

  it("should let explicit overrides win over env", async () => {
    vi.mocked(fs.readFile).mockRejectedValue(new Error("File not found"));
    process.env["DEBUGGER_HOST"] = "10.0.0.1";

    const config = await resolveDebugConfig({ host: "192.168.1.100" });

    expect(config.host).toBe("192.168.1.100");
  });

  it("should reject an invalid protocol", async () => {
    vi.mocked(fs.readFile).mockRejectedValue(new Error("File not found"));

    await expect(resolveDebugConfig({ protocol: "" })).rejects.toThrow();
  });
});
