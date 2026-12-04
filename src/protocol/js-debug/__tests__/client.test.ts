/**
 * Tests for the js-debug CDP client configuration and event mapping
 */

import { describe, it, expect, vi } from "vitest";
import { JsDebugClient } from "../client.js";
import type { DebugConfig } from "../../../types/config.js";

const base = (overrides: Partial<DebugConfig> = {}): DebugConfig =>
  ({
    protocol: "js-debug",
    host: "127.0.0.1",
    port: 9229,
    timeout: 30000,
    ...overrides,
  }) as DebugConfig;

describe("JsDebugClient (CDP)", () => {
  it("reports protocol name and supported languages", () => {
    const client = new JsDebugClient(base());
    expect(client.protocolName()).toBe("js-debug");
    expect(client.supportedLanguages()).toContain("javascript");
    expect(client.supportedLanguages()).toContain("typescript");
  });

  it("is not connected before connect() is called", () => {
    const client = new JsDebugClient(base());
    expect(client.isConnected()).toBe(false);
  });

  it("reports a paused-less main thread before any connection", async () => {
    const client = new JsDebugClient(base());
    const threads = await client.threads();
    expect(threads).toHaveLength(1);
    expect(threads[0]!.name).toBe("MainThread");
    expect(threads[0]!.id).toBe("1");
  });

  it("maps CDP stop reasons to unified event types", async () => {
    const client = new JsDebugClient(base());
    const handlePaused = (
      client as unknown as {
        handlePaused: (params: Record<string, unknown>) => void;
      }
    ).handlePaused.bind(client);

    handlePaused({
      callFrames: [
        {
          callFrameId: "f0",
          functionName: "main",
          location: { scriptId: "s1", lineNumber: 30, columnNumber: 0 },
        },
      ],
      reason: "Breakpoint",
      hitBreakpoints: ["1"],
    });
    const event = await client.waitForStopEvent(1000);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("breakpoint");
    expect(event!.threadId).toBe("1");

    handlePaused({ callFrames: [], reason: "exception" });
    const exceptionEvent = await client.waitForStopEvent(1000);
    expect(exceptionEvent!.type).toBe("exception");
  });

  it("preserves output events when scanning for stop events", async () => {
    const client = new JsDebugClient(base());
    const handleConsole = (
      client as unknown as {
        handleConsoleApi: (params: Record<string, unknown>) => void;
      }
    ).handleConsoleApi.bind(client);
    const handlePaused = (
      client as unknown as {
        handlePaused: (params: Record<string, unknown>) => void;
      }
    ).handlePaused.bind(client);

    handleConsole({ args: [{ type: "string", value: "hello" }] });
    handlePaused({ callFrames: [], reason: "other" });

    const stop = await client.waitForStopEvent(1000);
    expect(stop!.type).toBe("stopped");
    // The skipped output event is re-queued ahead for later consumers
    const output = await client.waitForEvent(1000);
    expect(output!.type).toBe("output");
    expect((output!.data as string[])[0]).toBe("hello");
  });

  it("deduplicates console output mirrored by the Log domain", async () => {
    const client = new JsDebugClient(base());
    const handleConsole = (
      client as unknown as {
        handleConsoleApi: (params: Record<string, unknown>) => void;
      }
    ).handleConsoleApi.bind(client);
    const handleLog = (
      client as unknown as {
        handleLogEntry: (params: Record<string, unknown>) => void;
      }
    ).handleLogEntry.bind(client);

    handleConsole({ args: [{ type: "string", value: "dupe" }] });
    handleLog({ entry: { source: "stdout", text: "dupe\n" } });

    const output = await client.waitForEvent(1000);
    expect(output?.type).toBe("output");
    expect((output!.data as string[])[0]).toBe("dupe");
    expect(await client.waitForEvent(200)).toBeNull();
  });

  it("simulates hit counts by resuming until the target hit is reached", async () => {
    const client = new JsDebugClient(base());
    const handlePaused = (
      client as unknown as {
        handlePaused: (params: Record<string, unknown>) => void;
      }
    ).handlePaused.bind(client);
    // Record the breakpoint with a target hit count of 3
    (
      client as unknown as {
        breakpointMap: Map<
          string,
          { id: string; cdpId: string; hitCount: number; targetHitCount?: number }
        >;
      }
    ).breakpointMap.set("bp_1", { id: "bp_1", cdpId: "cdp1", hitCount: 0, targetHitCount: 3 });

    const pausedParams = {
      callFrames: [],
      reason: "Breakpoint",
      hitBreakpoints: ["cdp1"],
    };
    handlePaused(pausedParams); // hit 1 -> auto resume, no event
    handlePaused(pausedParams); // hit 2 -> auto resume, no event
    let event = await client.waitForStopEvent(300);
    expect(event).toBeNull();

    handlePaused(pausedParams); // hit 3 -> stop delivered
    event = await client.waitForStopEvent(1000);
    expect(event).not.toBeNull();
    const bps = await client.breakpoints();
    expect(bps[0]!.hitCount).toBe(3);
  });

  describe("entry pause (launch sessions)", () => {
    const shouldPause = (client: JsDebugClient): boolean =>
      (
        client as unknown as {
          shouldPauseOnAttach: () => boolean;
        }
      ).shouldPauseOnAttach();

    it("pauses on attach for launch sessions by default", () => {
      const explicitLaunch = new JsDebugClient(base({ program: "app.js", launch: true }));
      expect(shouldPause(explicitLaunch)).toBe(true);
      const implicitLaunch = new JsDebugClient(base({ program: "app.js" }));
      expect(shouldPause(implicitLaunch)).toBe(true);
    });

    it("does not pause attach sessions by default", () => {
      const attach = new JsDebugClient(base({ program: "app.js", launch: false }));
      expect(shouldPause(attach)).toBe(false);
      const noProgram = new JsDebugClient(base());
      expect(shouldPause(noProgram)).toBe(false);
    });

    it("honors the explicit entryPause override", () => {
      const off = new JsDebugClient(base({ program: "app.js", entryPause: false }));
      expect(shouldPause(off)).toBe(false);
      const on = new JsDebugClient(base({ entryPause: true }));
      expect(shouldPause(on)).toBe(true);
    });
  });

  describe("step guards", () => {
    it("rejects step commands when not connected with an APIError", async () => {
      const client = new JsDebugClient(base());
      await expect(client.stepInto("1")).rejects.toThrow("Not connected");
    });

    it("rejects step commands while the target is running", async () => {
      const client = new JsDebugClient(base());
      const send = vi.fn(async () => ({}));
      (
        client as unknown as { transport: unknown; connected: boolean }
      ).transport = { isConnected: () => true, send };
      (client as unknown as { connected: boolean }).connected = true;
      await expect(client.stepOver("1")).rejects.toThrow(
        "Cannot step while the target is running",
      );
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe("jsEval", () => {
    it("does not forward UI context strings to Runtime.evaluate", async () => {
      const client = new JsDebugClient(base());
      const send = vi.fn(async () => ({ result: { type: "string", value: "42" } }));
      (
        client as unknown as { transport: unknown; connected: boolean }
      ).transport = { isConnected: () => true, send };
      (client as unknown as { connected: boolean }).connected = true;
      const out = await client.jsEval("1+1", "hover");
      expect(out.result).toBe("42");
      expect(send).toHaveBeenCalledWith("Runtime.evaluate", {
        expression: "1+1",
        returnByValue: false,
      });
    });

    it("throws a connection error instead of a TypeError when not connected", async () => {
      const client = new JsDebugClient(base());
      await expect(client.jsEval("1+1")).rejects.toThrow("Not connected");
    });
  });
});
