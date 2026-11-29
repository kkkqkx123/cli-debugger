/**
 * JavaScript/js-debug Exception E2E Tests
 *
 * Scenario: user enables uncaught exception breakpoints, the program throws,
 * and the debugger stops with exception details.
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

describe("JavaScript Exception E2E", () => {
  it("should stop on an uncaught exception and report exception info", async () => {
    if (!nodeAvail) return;
    stack = await launchJsDebugStack({ programName: "exceptions_app" });
    client = new JsDebugClient({
      protocol: "js-debug",
      host: "127.0.0.1",
      port: stack.cdpPort,
      cdpPort: stack.cdpPort,
      timeout: 15000,
      cwd: FIXTURE_DIR,
    });
    await client.connect();

    // Enable the uncaught exception filter (resolved against the adapter's
    // advertised filters).
    const bpId = await client.setBreakpoint("exception", undefined, "exception");
    expect(bpId).toBeDefined();

    // The exception fires ~300ms after start
    await client.resume();
    const event = await client.waitForStopEvent(20000);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("exception");

    const threads = await client.threads();
    expect(threads.length).toBeGreaterThan(0);

    const info = await client.exceptionInfo(threads[0]!.id);
    expect(info.description).toContain("boom");
    await client.resume();
  });
});
