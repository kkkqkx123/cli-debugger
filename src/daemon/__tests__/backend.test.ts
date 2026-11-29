/**
 * Tests for session backend capabilities and target teardown
 */

import { describe, it, expect, vi } from "vitest";
import type { DebugProtocol } from "../../protocol/base.js";
import type { DebugConfig } from "../../types/config.js";
import { capabilitiesFor, createSessionBackend } from "../backend.js";

const config = (protocol: string): DebugConfig => ({
  protocol,
  host: "127.0.0.1",
  port: 1,
  timeout: 1000,
});

const client = (reported: string, drain = false): DebugProtocol =>
  ({
    protocolName: () => reported,
    drainEvents: drain ? () => [] : undefined,
    close: vi.fn().mockResolvedValue(undefined),
  }) as unknown as DebugProtocol;

describe("capabilitiesFor", () => {
  it("marks DAP sessions as output and push based", () => {
    const caps = capabilitiesFor(config("dap"), client("dap", true));
    expect(caps).toEqual({
      output: true,
      launch: true,
      hitCount: true,
      drainEvents: true,
      eventMode: "push",
    });
  });

  it("marks JDWP as launch/hit-count capable but no output", () => {
    const caps = capabilitiesFor(config("jdwp"), client("jdwp"));
    expect(caps.output).toBe(false);
    expect(caps.launch).toBe(true);
    expect(caps.hitCount).toBe(true);
    expect(caps.eventMode).toBe("poll");
  });

  it("marks LLDB as internally launchable", () => {
    const caps = capabilitiesFor(config("lldb"), client("lldb"));
    expect(caps.launch).toBe(true);
    expect(caps.output).toBe(false);
  });

  it("uses the reported protocol for aliases", () => {
    const caps = capabilitiesFor(config("custom"), client("py-debug", true));
    expect(caps.output).toBe(true);
    expect(caps.eventMode).toBe("push");
  });
});

describe("createSessionBackend", () => {
  it("closes the client and managed target", async () => {
    const protocolClient = client("dap");
    const stop = vi.fn().mockResolvedValue(undefined);
    const backend = createSessionBackend("s1", config("dap"), protocolClient, {
      managed: true,
      stop,
    });
    expect(backend.capabilities.output).toBe(true);
    await backend.close();
    expect(protocolClient.close).toHaveBeenCalled();
    expect(stop).toHaveBeenCalled();
  });

  it("uses a no-op target by default", async () => {
    const backend = createSessionBackend("s1", config("jdwp"), client("jdwp"));
    expect(backend.target.managed).toBe(false);
    await backend.close();
  });

  it("promotes output capability for targets that capture stdout", () => {
    const backend = createSessionBackend("s1", config("jdwp"), client("jdwp"), {
      managed: true,
      stop: vi.fn().mockResolvedValue(undefined),
      drainOutput: () => [],
    });
    expect(backend.capabilities.output).toBe(true);
  });
});