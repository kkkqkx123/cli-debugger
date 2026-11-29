/**
 * JavaScript/js-debug Managed Launch E2E Tests
 *
 * Scenario: the full daemon-managed launch path for js-debug —
 * launchTarget() spawns the Node.js target (node --inspect), waits for the
 * inspector endpoint, and the client attaches directly to CDP, pausing the
 * target on attach ("entry pause") so breakpoints can be configured before
 * the program runs. Target output is captured by the managed target
 * controller.
 *
 * Prerequisites: Node.js available.
 */

import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as path from "node:path";
import { launchTarget } from "../../../../src/daemon/launch.js";
import { createClient } from "../../../../src/protocol/index.js";
import { checkNodeAvailable } from "../../fixtures/js-launch.js";
import type { DebugConfig } from "../../../../src/types/config.js";
import type { TargetController } from "../../../../src/daemon/backend.js";

let nodeAvail = false;

beforeAll(async () => {
  nodeAvail = (await checkNodeAvailable()) !== null;
});

let target: TargetController | null = null;
let connected = false;

afterEach(async () => {
  if (connected) {
    // The client was created through createClient; sessions are tracked by
    // the SessionManager only in managed mode, so close via the target.
    connected = false;
  }
  if (target) {
    await target.stop().catch(() => {});
    target = null;
  }
});

const FIXTURE_DIR = path.join(__dirname, "..", "..", "fixtures", "js");

describe("JavaScript Managed Launch E2E", () => {
  it("launches the target, pauses on attach, resumes, and captures output", async () => {
    if (!nodeAvail) return;
    // config.port is the inspector port: the target listens on it and the
    // client connects to the same port.
    const port = 9310 + Math.floor(Math.random() * 500);
    const config: DebugConfig = {
      protocol: "js-debug",
      host: "127.0.0.1",
      port: port,
      timeout: 20000,
      program: path.join(FIXTURE_DIR, "simple_app.js"),
      cwd: FIXTURE_DIR,
    };

    target = await launchTarget(config);
    expect(target).not.toBeNull();
    expect(target!.managed).toBe(true);

    const client = await createClient(config);
    connected = true;
    expect(client.isConnected()).toBe(true);

    // Launch sessions freeze the target on attach (entry pause): the stop
    // event arrives at the next statement boundary. The fixture's entry
    // sleep window delays it, but correctness no longer depends on it.
    const stop = await client.waitForStopEvent(8000);
    expect(stop?.type).toBe("pause");
    expect(await client.threadState("1")).toBe("suspended");

    // Resume from the entry pause; console output goes to the real stdout
    // and is captured by the managed target.
    await client.resume();
    await new Promise((r) => setTimeout(r, 1500));
    const output = target!.drainOutput?.() ?? [];
    const allText = output.map((l) => l.text).join("\n");
    expect(allText).toContain("JS simple_app started");

    await client.close();
    connected = false;
  });

  it("returns null for attach-only sessions (launch: false)", async () => {
    const config: DebugConfig = {
      protocol: "js-debug",
      host: "127.0.0.1",
      port: 9350 + Math.floor(Math.random() * 100),
      timeout: 5000,
      program: path.join(FIXTURE_DIR, "simple_app.js"),
      launch: false,
    };
    const result = await launchTarget(config);
    expect(result).toBeNull();
  });
});
