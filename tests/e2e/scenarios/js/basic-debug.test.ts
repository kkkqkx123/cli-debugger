/**
 * JavaScript/js-debug Basic Debug E2E Tests
 *
 * Real-world business scenarios:
 * - A: User connects to a running debug target via js-debug DAP adapter
 * - G: User disconnects cleanly
 * - I: User creates client through protocol factory
 *
 * Prerequisites:
 * - Node.js available
 * - A js-debug standalone adapter configured via CLI_DEBUGGER_JS_DEBUG_ADAPTER
 *   (pointing at the js-debug root containing src/dapDebugServer.js)
 */

import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { JsDebugClient, createClientWithoutConnect } from "../../../../src/protocol/index.js";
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
  if (!nodeAvail) {
    console.log(
      "js-debug adapter not configured (set CLI_DEBUGGER_JS_DEBUG_ADAPTER), skipping E2E tests",
    );
  }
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

describe("JavaScript Basic Debug E2E", () => {
  it("should connect and get protocol metadata (Scenario A)", async () => {
    if (!nodeAvail) return;
    stack = await launchJsDebugStack();

    const config: DebugConfig = {
      protocol: "js-debug",
      host: "127.0.0.1",
      port: stack.cdpPort,
      cdpPort: stack.cdpPort,
      timeout: 15000,
      cwd: FIXTURE_DIR,
    };

    client = new JsDebugClient(config);
    await client.connect();
    expect(client.isConnected()).toBe(true);

    expect(client.protocolName()).toBe("js-debug");
    expect(client.supportedLanguages()).toContain("javascript");
    expect(client.supportedLanguages()).toContain("typescript");

    const threads = await client.threads();
    expect(threads.length).toBeGreaterThan(0);

    await client.close();
    expect(client.isConnected()).toBe(false);
    client = null;
  });

  it("should create js-debug client through protocol factory (Scenario I)", async () => {
    if (!nodeAvail) return;
    stack = await launchJsDebugStack();

    const client2 = createClientWithoutConnect({
      protocol: "js-debug",
      host: "127.0.0.1",
      port: stack.cdpPort,
      cdpPort: stack.cdpPort,
      timeout: 15000,
    });
    expect(client2.protocolName()).toBe("js-debug");
    await client2.connect();
    expect(client2.isConnected()).toBe(true);
    await client2.close();
  });
});
