/**
 * JavaScript/js-debug Breakpoint E2E Tests
 *
 * Scenario: user sets a line breakpoint, continues execution, and the
 * debugger stops on the breakpoint.
 *
 * Prerequisites: js-debug standalone adapter via CLI_DEBUGGER_JS_DEBUG_ADAPTER.
 */

import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { JsDebugClient } from "../../../../src/protocol/index.js";
import * as path from "node:path";
import {
  launchJsDebugStack,
  terminateJsStack,
  checkNodeAvailable,
} from "../../fixtures/js-launch.js";
import type { LaunchedJsStack } from "../../fixtures/js-launch.js";
import type { DebugConfig } from "../../../../src/types/config.js";

let nodeAvail = false;

beforeAll(async () => {
  nodeAvail = (await checkNodeAvailable()) !== null;
});

let stack: LaunchedJsStack | null = null;
let client: JsDebugClient | null = null;

afterEach(async () => {
  if (client) {
    await client.close().catch(() => {});
    client = null;
  }
  if (stack) {
    await terminateJsStack(stack).catch(() => {});
    stack = null;
  }
});

const FIXTURE_DIR = path.join(__dirname, "..", "..", "fixtures", "js");

describe("JavaScript Breakpoint E2E", () => {
  it("should stop on a line breakpoint", async () => {
    if (!nodeAvail) return;
    stack = await launchJsDebugStack();
    client = new JsDebugClient({
      protocol: "js-debug",
      host: "127.0.0.1",
      port: stack.cdpPort,
      cdpPort: stack.cdpPort,
      timeout: 15000,
      cwd: FIXTURE_DIR,
    });
    await client.connect();

    const source = path.join(FIXTURE_DIR, "simple_app.js");
    // Break on "console.log(`add(...)`)" after the first add() call
    const bpId = await client.setBreakpoint(`${source}:42`);
    expect(bpId).toBeDefined();

    const list = await client.breakpoints();
    expect(list.length).toBe(1);
    expect(list[0]?.enabled).toBe(true);

    // The target runs to the breakpoint on its own after the attach window
    const event = await client.waitForStopEvent(20000);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("breakpoint");

    // The stack should show the breakpoint location
    const threads = await client.threads();
    expect(threads.length).toBeGreaterThan(0);
    const frames = await client.stack(threads[0]!.id);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]!.location).toContain(source);
    expect(frames[0]!.line).toBe(42);

    // Remove the breakpoint and let the program run to completion
    await client.removeBreakpoint(bpId);
    const remaining = await client.breakpoints();
    expect(remaining.length).toBe(0);
    await client.resume();
  });

  it("should set a conditional breakpoint that only fires when true", async () => {
    if (!nodeAvail) return;
    stack = await launchJsDebugStack();
    client = new JsDebugClient({
      protocol: "js-debug",
      host: "127.0.0.1",
      port: stack.cdpPort,
      cdpPort: stack.cdpPort,
      timeout: 15000,
      cwd: FIXTURE_DIR,
    });
    await client.connect();

    const source = path.join(FIXTURE_DIR, "simple_app.js");
    const bpId = await client.setBreakpoint(`${source}:12`, "a === 10 && b === 20");
    expect(bpId).toBeDefined();

    const event = await client.waitForStopEvent(20000);
    // The condition only holds for the add(x=10, y=20) call
    expect(event).not.toBeNull();
    expect(event!.type).toBe("breakpoint");

    const threads = await client.threads();
    const frames = await client.stack(threads[0]!.id);
    expect(frames[0]!.line).toBe(12);
    expect(frames[0]!.method).toContain("add");
    await client.resume();
  });
});
