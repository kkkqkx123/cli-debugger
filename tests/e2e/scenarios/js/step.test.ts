/**
 * JavaScript/js-debug Step E2E Tests
 *
 * Scenario: user steps through code with step-over and verifies the
 * location advances.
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

describe("JavaScript Step E2E", () => {
  it("should advance the location with step-over", async () => {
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
    // Stop right before the first assignment; the target runs to the
    // breakpoint on its own after the attach window.
    await client.setBreakpoint(`${source}:39`);
    const stopped = await client.waitForStopEvent(20000);
    expect(stopped).not.toBeNull();

    const threads0 = await client.threads();
    const threadId = threads0[0]!.id;
    const frames0 = await client.stack(threadId);
    const startLine = frames0[0]!.line;
    expect(startLine).toBe(39);

    // Step over the initial statements; the location must advance
    await client.stepOver(threadId);
    let event = await client.waitForStopEvent(15000);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("step");

    const frames1 = await client.stack(threadId);
    expect(frames1[0]!.line).toBeGreaterThan(startLine);

    // Continue stepping to observe further advancement
    await client.stepOver(threadId);
    event = await client.waitForStopEvent(15000);
    expect(event).not.toBeNull();

    const frames2 = await client.stack(threadId);
    expect(frames2[0]!.line).toBeGreaterThanOrEqual(frames1[0]!.line);
    await client.resume();
  });

  it("should step into a function call with step-into", async () => {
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
    // Stop right before the add(x, y) call; the target runs there on its own
    await client.setBreakpoint(`${source}:41`);
    const event = await client.waitForStopEvent(20000);
    expect(event).not.toBeNull();

    const threads = await client.threads();
    const threadId = threads[0]!.id;

    // Step into add()
    await client.stepInto(threadId);
    const stepEvent = await client.waitForStopEvent(15000);
    expect(stepEvent).not.toBeNull();

    const frames = await client.stack(threadId);
    expect(frames[0]!.method).toContain("add");
    await client.resume();
  });
});
