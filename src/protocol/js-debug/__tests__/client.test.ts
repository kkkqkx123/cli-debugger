/**
 * Tests for the js-debug CDP client configuration and event mapping
 */

import { describe, it, expect } from "vitest";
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
});
