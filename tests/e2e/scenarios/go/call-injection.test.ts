/**
 * Call function injection E2E tests for Go
 *
 * Exercises the DlvClient.callFunction wrapper against a real Delve
 * instance: pause on a breakpoint, inject a call to an existing function
 * and inspect the resulting debugger state. Skips gracefully when Go or
 * Delve is unavailable.
 *
 * Call injection is best-effort by design (see docs/dlv/execution.md);
 * the assertions here stay tolerant of Delve returning either a fresh
 * state or an injection-specific error shape.
 */

import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { DlvClient, createClientWithoutConnect } from "../../../../src/protocol/index.js";
import {
  checkGoAvailable,
  checkDelveAvailable,
  launchSimpleProgram,
  terminateDelve,
} from "../../fixtures/go-launch.js";
import type { LaunchedDelve } from "../../fixtures/go-launch.js";
import type { DebugConfig } from "../../../../src/types/config.js";

describe("Call Function Injection E2E (Go)", () => {
  let delve: LaunchedDelve | null = null;
  let client: DlvClient | null = null;
  let goAvailable = false;
  let dlvAvailable = false;

  beforeAll(async () => {
    goAvailable = await checkGoAvailable();
    dlvAvailable = await checkDelveAvailable();
    if (!goAvailable || !dlvAvailable) {
      console.log("Go or Delve is not available, skipping call injection E2E");
    }
  });

  afterEach(async () => {
    if (client) {
      try {
        await client.close();
      } catch {
        // Ignore close errors
      }
      client = null;
    }
    if (delve) {
      await terminateDelve(delve);
      delve = null;
    }
  });

  it("injects a call to main.add while paused on a breakpoint", async () => {
    if (!goAvailable || !dlvAvailable) {
      return;
    }

    delve = await launchSimpleProgram();

    const config: DebugConfig = {
      protocol: "dlv",
      host: "127.0.0.1",
      port: delve.debugPort,
      timeout: 15000,
    };

    client = createClientWithoutConnect(config) as DlvClient;
    await client.connect();
    expect(client.isConnected()).toBe(true);

    // Pause inside main.add, then inject a call to it.
    const bpId = await client.setBreakpoint("main.add");
    expect(bpId).toBeDefined();
    await client.resume();

    const threads = await client.threads();
    expect(threads.length).toBeGreaterThan(0);
    const threadId = String(threads[0]!.id);

    const result = await client.callFunction("main.add(1, 2)", threadId);
    // Delve returns the debugger state after the injected call.
    expect(result).toBeDefined();
    expect(result.State).toBeDefined();
  });
});
